//! Handle-based sandboxed [`ObjectStore`] for DataFusion reads (M4-19, D-016).
//!
//! When `ExecContext::sandbox` is set, [`DataFusionEngine`](crate::DataFusionEngine) replaces
//! DataFusion's default `LocalFileSystem` with [`SandboxedObjectStore`], which opens files
//! directly from verified handles instead of handing checked path strings to `LocalFileSystem`:
//!
//! - **Unix**: keeps an open directory file descriptor (`root_fd`) to the canonicalized sandbox
//!   root and walks every path component with `openat(..., O_NOFOLLOW | O_CLOEXEC)` and
//!   `readlinkat`. Symlinks whose targets stay inside `root_fd` are resolved strictly beneath
//!   `root_fd`; any `..` above `root_fd` or symlink targeting outside the root fails at open time
//!   with [`OutsideSandboxError`] (mapped to `DS3007`). Leaf files are opened with `O_NONBLOCK`
//!   and verified via `fstat` to be regular files so FIFOs/devices cannot hang or escape.
//! - **Windows**: keeps an open directory handle (`root_handle`) to the sandbox root, opens
//!   targets without `FILE_FLAG_OPEN_REPARSE_POINT` (so non-symlink reparse points such as
//!   OneDrive Files On-Demand placeholders, NTFS deduplication, and WOF compression hydrate and
//!   read normally), and verifies the opened kernel handle directly via `GetFileType`
//!   (`FILE_TYPE_DISK`) and `GetFinalPathNameByHandleW` against `root_handle`'s live final path.
//!   Because verification queries the already-opened handle rather than re-resolving a path string,
//!   intermediate-directory junction double-swap races cannot escape the sandbox.
//! - **All platforms**: hard links to files outside the root cannot be detected by path or open
//!   handle alone, because a hard link shares the same underlying inode with no link back to a
//!   single "original" directory.

use std::error::Error;
use std::fmt;

/// Typed error returned by [`SandboxedObjectStore`] when a path or symlink resolves outside the
/// configured sandbox root. Mapped to `DS3007` by [`crate::errors::ErrorContext`] and
/// [`crate::sources`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OutsideSandboxError {
    /// Display string of the allowed sandbox root directory (shown in `DS3007`'s note).
    pub root: String,
    /// Object-store location that failed, when known (used to attribute `DS3007` to the right
    /// scan in multi-scan queries).
    pub location: Option<String>,
}

impl fmt::Display for OutsideSandboxError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.location {
            Some(loc) => write!(
                f,
                "`{loc}` resolves outside the allowed sandbox root `{}`",
                self.root
            ),
            None => write!(
                f,
                "path resolves outside the allowed sandbox root `{}`",
                self.root
            ),
        }
    }
}

impl Error for OutsideSandboxError {}

#[cfg(not(target_arch = "wasm32"))]
mod native {
    use std::collections::{BTreeSet, HashSet, VecDeque};
    #[cfg(unix)]
    use std::ffi::OsString;
    use std::fmt;
    use std::fs::{File, Metadata};
    use std::io::{self, ErrorKind};
    use std::ops::Range;
    #[cfg(any(unix, windows))]
    use std::path::Component;
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::SystemTime;

    use async_trait::async_trait;
    use bytes::Bytes;
    use chrono::{DateTime, Utc};
    use datafusion::object_store::path::{Path as ObjectPath, PathPart};
    use datafusion::object_store::{
        self, Attributes, CopyOptions, GetOptions, GetResult, GetResultPayload, ListResult,
        MultipartUpload, ObjectMeta, ObjectStore, PutMultipartOptions, PutOptions, PutPayload,
        PutResult, RenameOptions,
    };
    use futures::StreamExt;
    use futures::stream::BoxStream;

    use super::OutsideSandboxError;
    #[cfg(unix)]
    use crate::sources::MAX_SYMLINK_HOPS;
    use crate::sources::{outside_sandbox_root_display, strip_verbatim};

    const STORE_NAME: &str = "SandboxedObjectStore";

    /// Result of opening a regular file inside the sandbox.
    #[derive(Debug)]
    pub(crate) struct OpenedFile {
        pub file: File,
        pub metadata: Metadata,
        pub canonical_path: PathBuf,
    }

    /// Errors produced when opening a path inside the sandbox.
    #[derive(Debug)]
    pub(crate) enum OpenError {
        OutsideSandbox,
        NotFound,
        IsDirectory,
        NotRegularFile,
        Io(io::Error),
    }

    /// Windows reparse tag for directory junctions and volume mount points.
    #[cfg(any(windows, test))]
    const REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
    /// Windows reparse tag for file and directory symbolic links.
    #[cfg(any(windows, test))]
    const REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;

    /// Returns `true` only for Windows reparse tags that redirect path resolution (symlinks and
    /// directory junctions / mount points), returning `false` for transparent storage reparse
    /// points such as OneDrive Files On-Demand (`IO_REPARSE_TAG_CLOUD*`), NTFS deduplication
    /// (`IO_REPARSE_TAG_DEDUP`), and WOF compression (`IO_REPARSE_TAG_WOF`).
    #[cfg(any(windows, test))]
    pub(super) fn is_link_reparse_tag(tag: u32) -> bool {
        #[cfg(windows)]
        {
            const _: () = assert!(
                REPARSE_TAG_MOUNT_POINT
                    == windows_sys::Win32::System::SystemServices::IO_REPARSE_TAG_MOUNT_POINT
            );
            const _: () = assert!(
                REPARSE_TAG_SYMLINK
                    == windows_sys::Win32::System::SystemServices::IO_REPARSE_TAG_SYMLINK
            );
        }
        matches!(tag, REPARSE_TAG_MOUNT_POINT | REPARSE_TAG_SYMLINK)
    }

    /// Minimal, isolated Win32 FFI helpers for verifying already-opened handles inside the sandbox.
    ///
    /// Safe Rust std does not expose querying the final path or file type of an already-opened
    /// `File` handle, enumerating entries directly from an open directory handle, nor inspecting a
    /// reparse point's tag without following or hydrating it.
    #[cfg(windows)]
    mod win_handle {
        use std::ffi::{OsString, c_void};
        use std::fs::{File, OpenOptions};
        use std::io;
        use std::mem::{offset_of, size_of};
        use std::os::windows::ffi::OsStringExt;
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use std::path::{Path, PathBuf};

        use windows_sys::Win32::Foundation::ERROR_NO_MORE_FILES;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_FULL_DIR_INFO, FILE_NAME_NORMALIZED,
            FILE_READ_ATTRIBUTES, FILE_TYPE_DISK, FileAttributeTagInfo, FileFullDirectoryInfo,
            FileFullDirectoryRestartInfo, GetFileInformationByHandleEx, GetFileType,
            GetFinalPathNameByHandleW,
        };

        /// Upper bound on UTF-16 code units returned by `GetFinalPathNameByHandleW` (NT paths are
        /// at most 32,767 code units; 65,536 leaves ample headroom while bounding allocation).
        const MAX_FINAL_PATH_UTF16: usize = 65_536;

        /// Queries the kernel's normalized final path for an already-opened `File` handle.
        #[expect(
            unsafe_code,
            reason = "Win32 GetFinalPathNameByHandleW has no safe std wrapper"
        )]
        pub(super) fn final_path_by_handle(file: &File, volume_flag: u32) -> io::Result<PathBuf> {
            let handle = file.as_raw_handle();
            let flags = FILE_NAME_NORMALIZED | volume_flag;
            let mut buf = vec![0u16; 260];
            loop {
                let cap = u32::try_from(buf.len()).unwrap_or(u32::MAX);
                // SAFETY: `handle` is borrowed from the live `File` for the duration of this call,
                // and `buf` provides `cap` writable `u16` elements for Win32 to populate.
                let len =
                    unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), cap, flags) };
                if len == 0 {
                    return Err(io::Error::last_os_error());
                }
                let len_usize = len as usize;
                if len_usize < buf.len() {
                    // Success: `len` is the UTF-16 length excluding the terminating NUL.
                    return Ok(PathBuf::from(OsString::from_wide(&buf[..len_usize])));
                }
                // Buffer too small: `len` is the required size including the terminating NUL.
                // Ensure strict growth so even a misbehaving driver returning `len == buf.len()`
                // cannot cause an infinite loop.
                let next_len = if len_usize == buf.len() {
                    len_usize + 1
                } else {
                    len_usize
                };
                if next_len > MAX_FINAL_PATH_UTF16 {
                    return Err(io::Error::other(
                        "final path exceeds maximum Windows path length",
                    ));
                }
                buf.resize(next_len, 0);
            }
        }

        /// Returns `true` only when `file` refers to a disk file or directory (rejecting character
        /// devices such as `CON`/`NUL`, named pipes, and unknown handles).
        #[expect(unsafe_code, reason = "Win32 GetFileType has no safe std wrapper")]
        pub(super) fn is_disk_handle(file: &File) -> bool {
            // SAFETY: `as_raw_handle()` returns a valid open handle owned by `file` for this call.
            unsafe { GetFileType(file.as_raw_handle()) == FILE_TYPE_DISK }
        }

        /// Queries the reparse tag of `path` without following the reparse point or hydrating
        /// cloud-synced files, returning `Ok(Some(tag))` if `path` is a reparse point.
        #[expect(
            unsafe_code,
            reason = "Win32 GetFileInformationByHandleEx(FileAttributeTagInfo) has no safe std wrapper"
        )]
        pub(super) fn reparse_tag_of_path(path: &Path) -> io::Result<Option<u32>> {
            let file = OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)?;
            let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
            let size = u32::try_from(size_of::<FILE_ATTRIBUTE_TAG_INFO>())
                .expect("FILE_ATTRIBUTE_TAG_INFO fits in u32");
            // SAFETY: `file.as_raw_handle()` is a valid open handle owned by `file`, and `info`
            // is a properly aligned `FILE_ATTRIBUTE_TAG_INFO` buffer of `size` bytes matching
            // `FileAttributeTagInfo`.
            let ok = unsafe {
                GetFileInformationByHandleEx(
                    file.as_raw_handle(),
                    FileAttributeTagInfo,
                    (&raw mut info).cast::<c_void>(),
                    size,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            if info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                Ok(Some(info.ReparseTag))
            } else {
                Ok(None)
            }
        }

        /// Enumerates entry names directly from an already-opened, verified directory `File`
        /// handle via `GetFileInformationByHandleEx(FileFullDirectoryInfo)`, avoiding any
        /// path-based reopen (`std::fs::read_dir`) after handle verification.
        #[expect(
            unsafe_code,
            reason = "Win32 GetFileInformationByHandleEx(FileFullDirectoryInfo) has no safe std wrapper"
        )]
        pub(super) fn read_dir_names_by_handle(dir: &File) -> io::Result<Vec<OsString>> {
            // 64 KiB, 8-byte aligned (satisfies `align_of::<FILE_FULL_DIR_INFO>() == 8`) and far
            // larger than the maximum single Windows directory entry (~580 bytes).
            let mut buf = vec![0u64; 8192];
            let buf_bytes = buf.len() * size_of::<u64>();
            let buf_bytes_u32 = u32::try_from(buf_bytes).expect("directory buffer fits in u32");
            let next_offset_off = offset_of!(FILE_FULL_DIR_INFO, NextEntryOffset);
            let name_len_off = offset_of!(FILE_FULL_DIR_INFO, FileNameLength);
            let name_off = offset_of!(FILE_FULL_DIR_INFO, FileName);

            let mut names = Vec::new();
            let mut first = true;

            loop {
                let class = if first {
                    FileFullDirectoryRestartInfo
                } else {
                    FileFullDirectoryInfo
                };
                first = false;

                // SAFETY: `dir.as_raw_handle()` is a valid open directory handle owned by `dir`,
                // and `buf` is a writable, 8-byte-aligned buffer of `buf_bytes_u32` bytes.
                let ok = unsafe {
                    GetFileInformationByHandleEx(
                        dir.as_raw_handle(),
                        class,
                        buf.as_mut_ptr().cast::<c_void>(),
                        buf_bytes_u32,
                    )
                };
                if ok == 0 {
                    let err = io::Error::last_os_error();
                    if err.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
                        break;
                    }
                    return Err(err);
                }

                let base = buf.as_ptr().cast::<u8>();
                let mut offset = 0usize;
                loop {
                    let header_end = offset
                        .checked_add(name_off)
                        .ok_or_else(|| io::Error::other("directory entry offset overflow"))?;
                    if header_end > buf_bytes {
                        return Err(io::Error::other("corrupt FILE_FULL_DIR_INFO entry offset"));
                    }
                    // SAFETY: `offset + name_off <= buf_bytes`, and both `NextEntryOffset` and
                    // `FileNameLength` precede `FileName` inside `FILE_FULL_DIR_INFO` (populated
                    // by Win32 above). Using `read_unaligned` avoids assuming driver-provided
                    // entry offsets maintain struct alignment.
                    let (next_entry_offset, name_bytes_u32) = unsafe {
                        let next = base
                            .add(offset + next_offset_off)
                            .cast::<u32>()
                            .read_unaligned();
                        let len = base
                            .add(offset + name_len_off)
                            .cast::<u32>()
                            .read_unaligned();
                        (next, len)
                    };
                    let name_bytes = name_bytes_u32 as usize;
                    let name_end = header_end
                        .checked_add(name_bytes)
                        .ok_or_else(|| io::Error::other("directory entry length overflow"))?;
                    if name_end > buf_bytes || !name_bytes.is_multiple_of(2) {
                        return Err(io::Error::other(
                            "corrupt FILE_FULL_DIR_INFO filename length",
                        ));
                    }
                    let code_units = name_bytes / 2;
                    let mut wide = Vec::with_capacity(code_units);
                    for i in 0..code_units {
                        // SAFETY: `header_end + (i + 1) * 2 <= name_end <= buf_bytes` within `buf`.
                        let unit =
                            unsafe { base.add(header_end + i * 2).cast::<u16>().read_unaligned() };
                        wide.push(unit);
                    }
                    if wide != [u16::from(b'.')] && wide != [u16::from(b'.'), u16::from(b'.')] {
                        names.push(OsString::from_wide(&wide));
                    }
                    let next = next_entry_offset as usize;
                    if next == 0 {
                        break;
                    }
                    offset = offset
                        .checked_add(next)
                        .ok_or_else(|| io::Error::other("directory NextEntryOffset overflow"))?;
                    if offset >= buf_bytes {
                        return Err(io::Error::other("corrupt FILE_FULL_DIR_INFO offset"));
                    }
                }
            }

            Ok(names)
        }
    }

    /// Returns `true` if `path` is a symbolic link or (on Windows) a directory junction / mount
    /// point, while returning `false` for non-link Windows reparse points such as OneDrive Files
    /// On-Demand placeholders, NTFS deduplication, or WOF compression.
    pub(crate) fn is_symlink_or_junction(path: &Path, meta: &Metadata) -> bool {
        if meta.file_type().is_symlink() {
            return true;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return match win_handle::reparse_tag_of_path(path) {
                    Ok(Some(tag)) => is_link_reparse_tag(tag),
                    Ok(None) => false,
                    // Ignore concurrent deletion or filesystems that do not support the query;
                    // fail closed on all other errors (such as `PermissionDenied` or sharing/IO
                    // errors) so an unreadable reparse point is never silently skipped or popped
                    // by `..`.
                    Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::Unsupported) => {
                        false
                    }
                    Err(_) => true,
                };
            }
        }
        #[cfg(not(windows))]
        let _ = path;
        false
    }

    /// Returns `true` when `target` (a normalized final path from `GetFinalPathNameByHandleW`)
    /// lies within `root` (likewise from `GetFinalPathNameByHandleW` with the same volume flags).
    #[cfg(windows)]
    fn is_within_final_path(target: &Path, root: &Path) -> bool {
        target.starts_with(root)
            && !target
                .components()
                .any(|c| matches!(c, Component::ParentDir))
    }

    /// Case-insensitive component prefix check used only for the Windows `VOLUME_NAME_GUID`
    /// pre-check (where `std::fs::canonicalize` cannot normalize casing because it uses
    /// `VOLUME_NAME_DOS`). Post-open `verify_handle` still enforces exact kernel-normalized paths.
    #[cfg(windows)]
    fn starts_with_ignore_case(target: &Path, root: &Path) -> bool {
        let mut target_comps = target.components();
        for root_comp in root.components() {
            let Some(target_comp) = target_comps.next() else {
                return false;
            };
            let eq = match (
                target_comp.as_os_str().to_str(),
                root_comp.as_os_str().to_str(),
            ) {
                (Some(t), Some(r)) => t.to_lowercase() == r.to_lowercase(),
                _ => target_comp.as_os_str() == root_comp.as_os_str(),
            };
            if !eq {
                return false;
            }
        }
        true
    }

    /// A verified, opened sandbox root directory.
    #[derive(Debug)]
    struct OpenedRoot {
        /// Canonicalized sandbox root (with any Windows verbatim prefix stripped).
        #[cfg(not(windows))]
        root_real: PathBuf,
        /// Absolute form of the configured root before symlink expansion, if it differs from
        /// `root_real` (for example `/var/...` vs `/private/var/...` on macOS).
        #[cfg(unix)]
        root_alias: Option<PathBuf>,
        #[cfg(unix)]
        root_fd: rustix::fd::OwnedFd,
        /// Open directory handle pinning the verified sandbox root on Windows.
        #[cfg(windows)]
        root_handle: File,
        /// Volume naming flag (`VOLUME_NAME_DOS`, or `VOLUME_NAME_GUID` on volumeless mounts)
        /// used consistently for both `root_handle` and every opened target handle.
        #[cfg(windows)]
        volume_flag: u32,
    }

    impl OpenedRoot {
        fn open(root: &Path) -> Option<Self> {
            #[cfg(unix)]
            {
                use rustix::fs::{Mode, OFlags};
                let canon = std::fs::canonicalize(root).ok()?;
                let root_real = strip_verbatim(&canon);
                let abs_root = if root.is_absolute() {
                    strip_verbatim(root)
                } else {
                    std::env::current_dir()
                        .ok()
                        .map(|cwd| strip_verbatim(&cwd.join(root)))
                        .unwrap_or_else(|| strip_verbatim(root))
                };
                let root_alias = (abs_root != root_real).then_some(abs_root);
                let root_fd = rustix::fs::open(
                    &root_real,
                    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
                    Mode::empty(),
                )
                .ok()?;
                Some(Self {
                    root_real,
                    root_alias,
                    root_fd,
                })
            }

            #[cfg(windows)]
            {
                use std::fs::OpenOptions;
                use std::os::windows::fs::OpenOptionsExt;
                use windows_sys::Win32::Storage::FileSystem::{
                    FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, VOLUME_NAME_DOS,
                    VOLUME_NAME_GUID,
                };

                let root_handle = OpenOptions::new()
                    .access_mode(FILE_READ_ATTRIBUTES)
                    .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                    .open(root)
                    .ok()?;
                if !win_handle::is_disk_handle(&root_handle) {
                    return None;
                }
                let meta = root_handle.metadata().ok()?;
                if !meta.is_dir() {
                    return None;
                }
                let volume_flag = if win_handle::final_path_by_handle(&root_handle, VOLUME_NAME_DOS)
                    .is_ok()
                {
                    VOLUME_NAME_DOS
                } else if win_handle::final_path_by_handle(&root_handle, VOLUME_NAME_GUID).is_ok() {
                    VOLUME_NAME_GUID
                } else {
                    return None;
                };
                Some(Self {
                    root_handle,
                    volume_flag,
                })
            }

            #[cfg(all(not(unix), not(windows)))]
            {
                let canon = std::fs::canonicalize(root).ok()?;
                let root_real = strip_verbatim(&canon);
                let meta = std::fs::metadata(&root_real).ok()?;
                if !meta.is_dir() {
                    return None;
                }
                Some(Self { root_real })
            }
        }

        /// Strips the sandbox root prefix from an absolute path using literal prefix matching
        /// against `root_real` or `root_alias`.
        #[cfg(unix)]
        fn strip_sandbox_prefix_literal<'a>(&self, path: &'a Path) -> Option<&'a Path> {
            if let Ok(rel) = path.strip_prefix(&self.root_real) {
                return Some(rel);
            }
            if let Some(alias) = &self.root_alias
                && let Ok(rel) = path.strip_prefix(alias)
            {
                return Some(rel);
            }
            None
        }

        /// Strips the sandbox root prefix from `path`, falling back to finding the shallowest
        /// non-`..` ancestor that canonicalizes to `root_real` (handling system symlink aliases
        /// such as macOS `/var` -> `/private/var` even when `root` was passed already canonical).
        #[cfg(unix)]
        fn strip_sandbox_prefix<'a>(&self, path: &'a Path) -> Option<&'a Path> {
            if let Some(rel) = self.strip_sandbox_prefix_literal(path) {
                return Some(rel);
            }
            let mut prefix = PathBuf::new();
            for component in path.components() {
                match component {
                    Component::ParentDir => break,
                    Component::CurDir => continue,
                    other => prefix.push(other.as_os_str()),
                }
                if let Ok(canon) = std::fs::canonicalize(&prefix)
                    && strip_verbatim(&canon) == self.root_real
                    && let Ok(rel) = path.strip_prefix(&prefix)
                {
                    return Some(rel);
                }
            }
            None
        }

        /// Computes the relative path beneath `root_fd` for an absolute path `abs`, handling
        /// relative paths that start from a `base_dir` outside the sandbox and step into the
        /// sandbox via `..` (e.g. `base_dir = cases/sources`, `sandbox = data`, path
        /// `../../data/orders.csv`).
        #[cfg(unix)]
        fn resolve_rel_path<'a>(
            &self,
            abs: &'a Path,
            resolved_buf: &'a mut PathBuf,
        ) -> Result<&'a Path, OpenError> {
            if let Some(rel) = self.strip_sandbox_prefix(abs) {
                return Ok(rel);
            }
            if abs.components().any(|c| matches!(c, Component::ParentDir)) {
                *resolved_buf =
                    crate::sources::resolve_real(abs).map_err(|()| OpenError::OutsideSandbox)?;
                return resolved_buf
                    .strip_prefix(&self.root_real)
                    .map_err(|_| OpenError::OutsideSandbox);
            }
            Err(OpenError::OutsideSandbox)
        }

        /// Opens a regular file inside this sandbox root, verifying every component.
        fn open_file(&self, path: &Path) -> Result<OpenedFile, OpenError> {
            let abs = make_absolute(path)?;
            self.open_file_abs(&abs)
        }

        #[cfg(unix)]
        fn step_into_dir(
            &self,
            name: OsString,
            stack: &mut Vec<(rustix::fd::OwnedFd, OsString)>,
            pending: &mut VecDeque<Step>,
            hops: &mut usize,
        ) -> Result<(), OpenError> {
            use rustix::fd::AsFd;
            use rustix::fs::{Mode, OFlags};
            use rustix::io::Errno;

            let dir_fd = stack
                .last()
                .map(|(fd, _)| fd.as_fd())
                .unwrap_or_else(|| self.root_fd.as_fd());
            match rustix::fs::openat(
                dir_fd,
                &name,
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            ) {
                Ok(child_fd) => {
                    stack.push((child_fd, name));
                    Ok(())
                }
                Err(errno) if is_symlink_or_notdir_errno(errno) => self.handle_symlink_open_err(
                    name,
                    errno,
                    errno == Errno::NOTDIR,
                    stack,
                    pending,
                    hops,
                ),
                Err(Errno::NOENT) => Err(OpenError::NotFound),
                Err(other) => Err(OpenError::Io(io::Error::from(other))),
            }
        }

        #[cfg(unix)]
        fn handle_symlink_open_err(
            &self,
            name: OsString,
            open_errno: rustix::io::Errno,
            notdir_possible: bool,
            stack: &mut Vec<(rustix::fd::OwnedFd, OsString)>,
            pending: &mut VecDeque<Step>,
            hops: &mut usize,
        ) -> Result<(), OpenError> {
            use rustix::fd::AsFd;
            use rustix::io::Errno;
            use std::os::unix::ffi::OsStrExt;

            let dir_fd = stack
                .last()
                .map(|(fd, _)| fd.as_fd())
                .unwrap_or_else(|| self.root_fd.as_fd());
            match rustix::fs::readlinkat(dir_fd, &name, Vec::new()) {
                Ok(target) => {
                    if *hops >= MAX_SYMLINK_HOPS {
                        return Err(OpenError::Io(io::Error::from(Errno::LOOP)));
                    }
                    *hops += 1;
                    let target_path = Path::new(std::ffi::OsStr::from_bytes(target.as_bytes()));
                    self.resolve_symlink_target(target_path, stack, pending)
                }
                Err(Errno::INVAL) if !notdir_possible => {
                    // Entry changed from symlink to non-symlink between `openat` and `readlinkat`;
                    // retry bounded by `MAX_SYMLINK_HOPS`.
                    if *hops >= MAX_SYMLINK_HOPS {
                        return Err(OpenError::Io(io::Error::from(Errno::LOOP)));
                    }
                    *hops += 1;
                    pending.push_front(Step::Normal(name));
                    Ok(())
                }
                Err(Errno::INVAL) => Err(OpenError::Io(io::Error::from(open_errno))),
                Err(Errno::NOENT) => Err(OpenError::NotFound),
                Err(other) => Err(OpenError::Io(io::Error::from(other))),
            }
        }

        #[cfg(unix)]
        fn open_file_abs(&self, abs: &Path) -> Result<OpenedFile, OpenError> {
            use rustix::fd::{AsFd, OwnedFd};
            use rustix::fs::{Mode, OFlags};
            use rustix::io::Errno;

            let mut resolved_buf = PathBuf::new();
            let rel = self.resolve_rel_path(abs, &mut resolved_buf)?;
            let mut pending = VecDeque::new();
            push_steps_front(&mut pending, rel)?;
            if pending.is_empty() {
                return Err(OpenError::IsDirectory);
            }

            let mut stack: Vec<(OwnedFd, OsString)> = Vec::new();
            let mut hops = 0usize;

            while let Some(step) = pending.pop_front() {
                match step {
                    Step::ParentDir => {
                        if stack.pop().is_none() {
                            return Err(OpenError::OutsideSandbox);
                        }
                    }
                    Step::Normal(name) => {
                        if !pending.is_empty() {
                            self.step_into_dir(name, &mut stack, &mut pending, &mut hops)?;
                        } else {
                            let dir_fd = stack
                                .last()
                                .map(|(fd, _)| fd.as_fd())
                                .unwrap_or_else(|| self.root_fd.as_fd());
                            match rustix::fs::openat(
                                dir_fd,
                                &name,
                                OFlags::RDONLY
                                    | OFlags::NOFOLLOW
                                    | OFlags::CLOEXEC
                                    | OFlags::NONBLOCK,
                                Mode::empty(),
                            ) {
                                Ok(fd) => {
                                    let file = File::from(fd);
                                    let metadata = file.metadata().map_err(OpenError::Io)?;
                                    if metadata.is_dir() {
                                        return Err(OpenError::IsDirectory);
                                    }
                                    if !metadata.is_file() {
                                        return Err(OpenError::NotRegularFile);
                                    }
                                    let mut canonical_path = self.root_real.clone();
                                    for (_, seg) in &stack {
                                        canonical_path.push(seg);
                                    }
                                    canonical_path.push(&name);
                                    return Ok(OpenedFile {
                                        file,
                                        metadata,
                                        canonical_path,
                                    });
                                }
                                Err(errno) if is_symlink_errno(errno) => {
                                    self.handle_symlink_open_err(
                                        name,
                                        errno,
                                        false,
                                        &mut stack,
                                        &mut pending,
                                        &mut hops,
                                    )?;
                                }
                                Err(Errno::NOENT) => return Err(OpenError::NotFound),
                                Err(Errno::ISDIR) => return Err(OpenError::IsDirectory),
                                // Opening a Unix domain socket fails before returning an fd
                                // (`EOPNOTSUPP` on macOS/BSD, `ENXIO` on Linux).
                                Err(Errno::OPNOTSUPP | Errno::NXIO) => {
                                    return Err(OpenError::NotRegularFile);
                                }
                                Err(other) => return Err(OpenError::Io(io::Error::from(other))),
                            }
                        }
                    }
                }
            }

            // Reaching the end of the component queue without opening a leaf means the target
            // resolved to a directory (for example a symlink pointing to `.` or to the root).
            Err(OpenError::IsDirectory)
        }

        #[cfg(unix)]
        fn resolve_symlink_target(
            &self,
            target: &Path,
            stack: &mut Vec<(rustix::fd::OwnedFd, OsString)>,
            pending: &mut VecDeque<Step>,
        ) -> Result<(), OpenError> {
            if target.is_absolute() {
                let rel = self
                    .strip_sandbox_prefix(target)
                    .ok_or(OpenError::OutsideSandbox)?;
                stack.clear();
                return push_steps_front(pending, rel);
            }
            if let Some(tail) = self.reanchor_relative_climb(stack, target)? {
                stack.clear();
                for step in tail.into_iter().rev() {
                    pending.push_front(step);
                }
                return Ok(());
            }
            push_steps_front(pending, target)
        }

        /// Handles relative symlink targets that climb directly above `root_fd` and re-enter the
        /// sandbox root (for example `root/latest.csv -> ../root/v2.csv` or
        /// `root/cur -> ../root/sub`).
        ///
        /// Returns:
        /// - `Ok(None)` when `target` does not climb directly above `root` (so normal step-by-step
        ///   `openat` traversal handles it).
        /// - `Ok(Some(tail))` when `target` climbs above `root` and descends straight back into
        ///   `root_real`; `tail` is the un-normalized remainder inside the root, which will be
        ///   walked component-by-component from `root_fd` with `O_NOFOLLOW` so symlinks such as
        ///   `../root/escape_dir/../v2.csv` are never lexically collapsed.
        /// - `Err(OpenError::OutsideSandbox)` when `target` climbs directly above `root` and does
        ///   not descend straight back into `root_real`.
        #[cfg(unix)]
        fn reanchor_relative_climb(
            &self,
            stack: &[(rustix::fd::OwnedFd, OsString)],
            target: &Path,
        ) -> Result<Option<Vec<Step>>, OpenError> {
            // Check whether leading `..` components climb above the current stack depth before
            // encountering any unverified `Normal` segment.
            let mut depth = stack.len();
            let mut climbs_directly = false;
            for component in target.components() {
                match component {
                    Component::CurDir => {}
                    Component::ParentDir => {
                        if depth == 0 {
                            climbs_directly = true;
                            break;
                        }
                        depth -= 1;
                    }
                    Component::Normal(_) => break,
                    Component::RootDir | Component::Prefix(_) => {
                        return Err(OpenError::OutsideSandbox);
                    }
                }
            }
            if !climbs_directly {
                return Ok(None);
            }
            // `..` inside a real directory always traverses `root_real`'s physical parent, never a
            // symlinked `root_alias`, so re-anchor strictly against `root_real`.
            try_reanchor_against(&self.root_real, stack, target)
                .map(Some)
                .ok_or(OpenError::OutsideSandbox)
        }

        /// Opens a directory inside the sandbox root via component-wise `openat(..., O_NOFOLLOW)`,
        /// returning a fresh independent directory fd (safe for `Dir::new`) and its canonical path.
        #[cfg(unix)]
        fn open_dir_abs(&self, abs: &Path) -> Result<(rustix::fd::OwnedFd, PathBuf), OpenError> {
            use rustix::fd::OwnedFd;
            use rustix::fs::{Mode, OFlags};

            let mut resolved_buf = PathBuf::new();
            let rel = self.resolve_rel_path(abs, &mut resolved_buf)?;
            let mut pending = VecDeque::new();
            push_steps_front(&mut pending, rel)?;

            let mut stack: Vec<(OwnedFd, OsString)> = Vec::new();
            let mut hops = 0usize;

            while let Some(step) = pending.pop_front() {
                match step {
                    Step::ParentDir => {
                        if stack.pop().is_none() {
                            return Err(OpenError::OutsideSandbox);
                        }
                    }
                    Step::Normal(name) => {
                        self.step_into_dir(name, &mut stack, &mut pending, &mut hops)?;
                    }
                }
            }

            let mut canonical_path = self.root_real.clone();
            for (_, seg) in &stack {
                canonical_path.push(seg);
            }
            let fd = match stack.pop() {
                Some((fd, _)) => fd,
                None => rustix::fs::openat(
                    &self.root_fd,
                    ".",
                    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
                    Mode::empty(),
                )
                .map_err(|e| OpenError::Io(io::Error::from(e)))?,
            };
            Ok((fd, canonical_path))
        }

        #[cfg(windows)]
        fn current_root_final(&self) -> Result<PathBuf, OpenError> {
            win_handle::final_path_by_handle(&self.root_handle, self.volume_flag)
                .map_err(|_| OpenError::OutsideSandbox)
        }

        #[cfg(windows)]
        fn verify_handle(&self, file: &File) -> Result<PathBuf, OpenError> {
            if !win_handle::is_disk_handle(file) {
                return Err(OpenError::NotRegularFile);
            }
            let root_final = self.current_root_final()?;
            let file_final = win_handle::final_path_by_handle(file, self.volume_flag)
                .map_err(|_| OpenError::OutsideSandbox)?;
            if !is_within_final_path(&file_final, &root_final) {
                return Err(OpenError::OutsideSandbox);
            }
            Ok(strip_verbatim(&file_final))
        }

        #[cfg(windows)]
        fn precheck_within_root(&self, resolved: &Path, root_real: &Path) -> bool {
            if resolved.starts_with(root_real) {
                return true;
            }
            if self.volume_flag == windows_sys::Win32::Storage::FileSystem::VOLUME_NAME_GUID {
                return starts_with_ignore_case(resolved, root_real);
            }
            false
        }

        #[cfg(windows)]
        fn classify_open_error(&self, abs: &Path, err: io::Error) -> OpenError {
            // Re-query `root_handle` live and re-resolve `abs`: if a concurrent swap replaced the
            // root or turned `abs` into a dangling or unreadable escaping symlink/junction between
            // the pre-check and `open`, fail closed with `OutsideSandbox` rather than leaking
            // `NotFound` or `PermissionDenied` for an outside target.
            let Ok(root_final) = self.current_root_final() else {
                return OpenError::OutsideSandbox;
            };
            let root_real = strip_verbatim(&root_final);
            match crate::sources::resolve_real(abs) {
                Ok(rechecked) if self.precheck_within_root(&rechecked, &root_real) => {}
                _ => return OpenError::OutsideSandbox,
            }
            match err.kind() {
                ErrorKind::NotFound => OpenError::NotFound,
                _ => OpenError::Io(err),
            }
        }

        #[cfg(windows)]
        fn open_file_abs(&self, abs: &Path) -> Result<OpenedFile, OpenError> {
            self.open_file_abs_with_mode(abs, None)
        }

        /// Opens `abs` with metadata-only (`FILE_READ_ATTRIBUTES`) access on Windows, verifying
        /// handle confinement without requesting read data access (so directory listings and
        /// `DS3001` nearby-file checks neither hydrate OneDrive placeholders nor fail on sibling
        /// `ERROR_SHARING_VIOLATION` locks).
        #[cfg(windows)]
        fn stat_file_abs(&self, abs: &Path) -> Result<OpenedFile, OpenError> {
            use windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES;
            self.open_file_abs_with_mode(abs, Some(FILE_READ_ATTRIBUTES))
        }

        #[cfg(windows)]
        fn open_file_abs_with_mode(
            &self,
            abs: &Path,
            access_mode: Option<u32>,
        ) -> Result<OpenedFile, OpenError> {
            use std::fs::OpenOptions;
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;

            let root_real = strip_verbatim(&self.current_root_final()?);
            // Pre-check symlink/junction-resolved path so obvious escapes (including dangling or
            // missing targets under an escaping junction/symlink) fail with `OutsideSandbox`
            // (`DS3007`) without touching paths outside the root.
            let resolved =
                crate::sources::resolve_real(abs).map_err(|()| OpenError::OutsideSandbox)?;
            if !self.precheck_within_root(&resolved, &root_real) {
                return Err(OpenError::OutsideSandbox);
            }

            // Open WITHOUT `FILE_FLAG_OPEN_REPARSE_POINT` so non-symlink reparse points (OneDrive
            // Files On-Demand placeholders, NTFS deduplication, WOF compression) hydrate and read
            // normally, while symlinks/junctions resolve to their target handle whose final path
            // is verified immediately below via `GetFinalPathNameByHandleW`.
            // `FILE_FLAG_BACKUP_SEMANTICS` allows opening a directory handle so `metadata.is_dir()`
            // returns `OpenError::IsDirectory` instead of `PermissionDenied`.
            let mut opts = OpenOptions::new();
            match access_mode {
                Some(mode) => {
                    opts.access_mode(mode);
                }
                None => {
                    opts.read(true);
                }
            }
            let file = opts
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(abs)
                .map_err(|e| self.classify_open_error(abs, e))?;

            // Authoritative handle-level check: verify the opened kernel handle itself resides
            // inside `root_handle` BEFORE inspecting metadata or reading any bytes. Even if an
            // intermediate directory was swapped to a junction and swapped back around `open`, the
            // handle's final path still points to the outside target and fails closed with `DS3007`.
            let canonical_path = self.verify_handle(&file)?;

            let metadata = file.metadata().map_err(OpenError::Io)?;
            if metadata.is_dir() {
                return Err(OpenError::IsDirectory);
            }
            if !metadata.is_file() {
                return Err(OpenError::NotRegularFile);
            }

            Ok(OpenedFile {
                file,
                metadata,
                canonical_path,
            })
        }

        #[cfg(windows)]
        fn open_dir_abs(&self, abs: &Path) -> Result<(File, PathBuf), OpenError> {
            use std::fs::OpenOptions;
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES,
            };

            let root_real = strip_verbatim(&self.current_root_final()?);
            let resolved =
                crate::sources::resolve_real(abs).map_err(|()| OpenError::OutsideSandbox)?;
            if !self.precheck_within_root(&resolved, &root_real) {
                return Err(OpenError::OutsideSandbox);
            }

            // Request `FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES` with default full sharing so we
            // enumerate entries directly from this verified handle via
            // `GetFileInformationByHandleEx(FileFullDirectoryInfo)` without reopening by path or
            // risking `ERROR_SHARING_VIOLATION` against concurrent readers/renamers.
            let dir = OpenOptions::new()
                .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(abs)
                .map_err(|e| self.classify_open_error(abs, e))?;

            let canonical_path = self.verify_handle(&dir)?;
            let metadata = dir.metadata().map_err(OpenError::Io)?;
            if !metadata.is_dir() {
                return Err(OpenError::NotRegularFile);
            }
            Ok((dir, canonical_path))
        }

        #[cfg(all(not(unix), not(windows)))]
        fn open_file_abs(&self, abs: &Path) -> Result<OpenedFile, OpenError> {
            let resolved =
                crate::sources::resolve_real(abs).map_err(|()| OpenError::OutsideSandbox)?;
            if !resolved.starts_with(&self.root_real) {
                return Err(OpenError::OutsideSandbox);
            }
            let target_real = match std::fs::canonicalize(abs) {
                Ok(canon) => strip_verbatim(&canon),
                Err(e) if e.kind() == ErrorKind::NotFound => return Err(OpenError::NotFound),
                Err(e) => return Err(OpenError::Io(e)),
            };
            if !target_real.starts_with(&self.root_real) {
                return Err(OpenError::OutsideSandbox);
            }
            let file = File::open(&target_real).map_err(|e| match e.kind() {
                ErrorKind::NotFound => OpenError::NotFound,
                _ => OpenError::Io(e),
            })?;
            let metadata = file.metadata().map_err(OpenError::Io)?;
            if metadata.is_dir() {
                return Err(OpenError::IsDirectory);
            }
            if !metadata.is_file() {
                return Err(OpenError::NotRegularFile);
            }
            let recheck = std::fs::canonicalize(&target_real)
                .map(|c| strip_verbatim(&c))
                .map_err(|_| OpenError::OutsideSandbox)?;
            if !recheck.starts_with(&self.root_real) {
                return Err(OpenError::OutsideSandbox);
            }
            Ok(OpenedFile {
                file,
                metadata,
                canonical_path: recheck,
            })
        }
    }

    #[cfg(unix)]
    enum Step {
        ParentDir,
        Normal(OsString),
    }

    #[cfg(unix)]
    fn try_reanchor_against(
        base: &Path,
        stack: &[(rustix::fd::OwnedFd, OsString)],
        target: &Path,
    ) -> Option<Vec<Step>> {
        let base_comps: Vec<OsString> = base
            .components()
            .filter_map(|c| match c {
                Component::Normal(s) => Some(s.to_os_string()),
                _ => None,
            })
            .collect();
        let mut cur = base_comps.clone();
        for (_, seg) in stack {
            cur.push(seg.clone());
        }
        let mut iter = target.components();
        let mut climbed_above_root = false;
        let mut descending = false;
        while let Some(comp) = iter.next() {
            match comp {
                Component::CurDir => {}
                Component::ParentDir => {
                    if descending {
                        // Never lexically collapse an unverified outside segment such as
                        // `../outside/../root/v2.csv`.
                        return None;
                    }
                    cur.pop()?;
                    if cur.len() < base_comps.len() {
                        climbed_above_root = true;
                    }
                }
                Component::Normal(s) => {
                    if !climbed_above_root {
                        return None;
                    }
                    descending = true;
                    if base_comps.get(cur.len()).map(OsString::as_os_str) != Some(s) {
                        return None;
                    }
                    cur.push(s.to_os_string());
                }
                Component::RootDir | Component::Prefix(_) => return None,
            }
            if climbed_above_root && cur == base_comps {
                let mut tail = Vec::new();
                for rest in iter {
                    match rest {
                        Component::CurDir => {}
                        Component::ParentDir => tail.push(Step::ParentDir),
                        Component::Normal(s) => tail.push(Step::Normal(s.to_os_string())),
                        Component::RootDir | Component::Prefix(_) => return None,
                    }
                }
                return Some(tail);
            }
        }
        None
    }

    #[cfg(unix)]
    fn push_steps_front(pending: &mut VecDeque<Step>, rel: &Path) -> Result<(), OpenError> {
        let mut steps = Vec::new();
        for component in rel.components() {
            match component {
                Component::CurDir => {}
                Component::ParentDir => steps.push(Step::ParentDir),
                Component::Normal(s) => steps.push(Step::Normal(s.to_os_string())),
                Component::RootDir | Component::Prefix(_) => {
                    return Err(OpenError::OutsideSandbox);
                }
            }
        }
        for step in steps.into_iter().rev() {
            pending.push_front(step);
        }
        Ok(())
    }

    #[cfg(unix)]
    fn is_symlink_errno(errno: rustix::io::Errno) -> bool {
        errno == rustix::io::Errno::LOOP || errno == rustix::io::Errno::MLINK
    }

    #[cfg(unix)]
    fn is_symlink_or_notdir_errno(errno: rustix::io::Errno) -> bool {
        is_symlink_errno(errno) || errno == rustix::io::Errno::NOTDIR
    }

    fn make_absolute(path: &Path) -> Result<PathBuf, OpenError> {
        if path.is_absolute() {
            Ok(strip_verbatim(path))
        } else {
            let cwd = std::env::current_dir().map_err(OpenError::Io)?;
            Ok(strip_verbatim(&cwd.join(path)))
        }
    }

    /// Joins a literal filename segment onto an [`ObjectPath`] without percent-encoding characters
    /// such as `[`, `]`, `%`, or `#` (matching [`ObjectPath::from_absolute_path`]).
    fn join_segment(prefix: &ObjectPath, name: &str) -> Option<ObjectPath> {
        let part = PathPart::parse(name).ok()?;
        Some(prefix.clone().join(part))
    }

    /// Opens `path` inside `root` through the handle-verified sandbox opener.
    pub(crate) fn open_in_sandbox(root: &Path, path: &Path) -> Result<OpenedFile, OpenError> {
        let opened = OpenedRoot::open(root).ok_or(OpenError::OutsideSandbox)?;
        opened.open_file(path)
    }

    /// Lists regular filenames in `path`'s parent directory strictly inside `root` (for `DS3001`
    /// did-you-mean suggestions). Returns an empty list if the parent is missing, unreadable, or
    /// resolves outside the sandbox so outside filenames can never leak on a directory swap.
    pub(crate) fn list_nearby_files_in_sandbox(root: &Path, path: &Path) -> Vec<String> {
        let Some(parent) = path.parent() else {
            return Vec::new();
        };
        let Some(opened_root) = OpenedRoot::open(root) else {
            return Vec::new();
        };
        let Ok(abs_parent) = make_absolute(parent) else {
            return Vec::new();
        };

        #[cfg(unix)]
        {
            use rustix::fs::Dir;
            use std::os::unix::ffi::OsStrExt;

            let Ok((dir_fd, dir_path)) = opened_root.open_dir_abs(&abs_parent) else {
                return Vec::new();
            };
            let Ok(mut dir) = Dir::new(dir_fd) else {
                return Vec::new();
            };
            let mut names = Vec::new();
            while let Some(Ok(entry)) = dir.read() {
                let bytes = entry.file_name().to_bytes();
                if bytes == b"." || bytes == b".." {
                    continue;
                }
                let Ok(name) = std::str::from_utf8(bytes) else {
                    continue;
                };
                if opened_root
                    .open_file_abs(&dir_path.join(std::ffi::OsStr::from_bytes(bytes)))
                    .is_ok()
                {
                    names.push(name.to_string());
                }
            }
            names.sort();
            names
        }

        #[cfg(windows)]
        {
            let Ok((dir_handle, dir_canon)) = opened_root.open_dir_abs(&abs_parent) else {
                return Vec::new();
            };
            let Ok(entries) = win_handle::read_dir_names_by_handle(&dir_handle) else {
                return Vec::new();
            };
            let mut names = Vec::new();
            for entry_name in entries {
                if let Ok(name) = entry_name.into_string()
                    && opened_root.stat_file_abs(&dir_canon.join(&name)).is_ok()
                {
                    names.push(name);
                }
            }
            names.sort();
            names
        }

        #[cfg(all(not(unix), not(windows)))]
        {
            let Ok(resolved) = crate::sources::resolve_real(&abs_parent) else {
                return Vec::new();
            };
            if !resolved.starts_with(&opened_root.root_real) {
                return Vec::new();
            }
            let Ok(canon) = std::fs::canonicalize(&resolved).map(|c| strip_verbatim(&c)) else {
                return Vec::new();
            };
            if !canon.starts_with(&opened_root.root_real) {
                return Vec::new();
            }
            let Ok(entries) = std::fs::read_dir(&canon) else {
                return Vec::new();
            };
            let mut names = Vec::new();
            for entry in entries.filter_map(Result::ok) {
                if let Ok(name) = entry.file_name().into_string()
                    && opened_root.open_file_abs(&entry.path()).is_ok()
                {
                    names.push(name);
                }
            }
            names.sort();
            names
        }
    }

    /// Read-only [`ObjectStore`] confining all `file://` accesses to a single sandbox root.
    #[derive(Debug, Clone)]
    pub(crate) struct SandboxedObjectStore {
        shown_root: String,
        opened: Option<Arc<OpenedRoot>>,
    }

    impl fmt::Display for SandboxedObjectStore {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "{STORE_NAME}({})", self.shown_root)
        }
    }

    impl SandboxedObjectStore {
        /// Builds a sandboxed object store rooted at `root`. If `root` does not exist or cannot
        /// be opened as a directory, the store fails closed with [`OutsideSandboxError`] on every
        /// operation.
        pub(crate) fn new(root: &Path) -> Self {
            Self {
                shown_root: outside_sandbox_root_display(root),
                opened: OpenedRoot::open(root).map(Arc::new),
            }
        }

        /// Opens a filesystem path through this store's already-opened sandbox root handle.
        pub(crate) fn open_path(&self, path: &Path) -> Result<OpenedFile, OpenError> {
            let Some(root) = &self.opened else {
                return Err(OpenError::OutsideSandbox);
            };
            root.open_file(path)
        }

        fn outside_error(&self, location: Option<&ObjectPath>) -> object_store::Error {
            object_store::Error::Generic {
                store: STORE_NAME,
                source: Box::new(OutsideSandboxError {
                    root: self.shown_root.clone(),
                    location: location.map(|p| p.as_ref().to_string()),
                }),
            }
        }

        fn map_open_error(&self, err: OpenError, location: &ObjectPath) -> object_store::Error {
            match err {
                OpenError::OutsideSandbox => self.outside_error(Some(location)),
                OpenError::NotFound => object_store::Error::NotFound {
                    path: location.to_string(),
                    source: Box::new(io::Error::new(ErrorKind::NotFound, "file not found")),
                },
                OpenError::IsDirectory => object_store::Error::NotFound {
                    path: location.to_string(),
                    source: Box::new(io::Error::new(ErrorKind::NotFound, "is directory")),
                },
                OpenError::NotRegularFile => object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(io::Error::other("not a regular file")),
                },
                OpenError::Io(source) => object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(source),
                },
            }
        }

        fn open_location_sync(&self, location: &ObjectPath) -> object_store::Result<OpenedFile> {
            let Some(root) = &self.opened else {
                return Err(self.outside_error(Some(location)));
            };
            let fs_path =
                object_path_to_fs(location).ok_or_else(|| self.outside_error(Some(location)))?;
            root.open_file_abs(&fs_path)
                .map_err(|e| self.map_open_error(e, location))
        }

        /// Lists objects recursively under `prefix`.
        ///
        /// DataFusion only invokes `list` as a fallback after `head()` returns `NotFound`.
        /// Non-regular files (FIFOs, sockets) and `PermissionDenied` siblings are skipped (matching
        /// `LocalFileSystem`), while any escaping symlink fails closed with `OutsideSandboxError`.
        fn list_sync(&self, prefix: Option<&ObjectPath>) -> object_store::Result<Vec<ObjectMeta>> {
            let Some(prefix) = prefix else {
                // `None` means the entire filesystem root (`/`), which is outside any sandbox.
                return Err(self.outside_error(None));
            };
            let Some(root) = &self.opened else {
                return Err(self.outside_error(Some(prefix)));
            };
            let fs_path =
                object_path_to_fs(prefix).ok_or_else(|| self.outside_error(Some(prefix)))?;

            #[cfg(unix)]
            {
                let (dir_fd, dir_path) = match root.open_dir_abs(&fs_path) {
                    Ok(pair) => pair,
                    Err(OpenError::OutsideSandbox) => return Err(self.outside_error(Some(prefix))),
                    Err(
                        OpenError::NotFound | OpenError::IsDirectory | OpenError::NotRegularFile,
                    ) => {
                        return Ok(Vec::new());
                    }
                    Err(OpenError::Io(e))
                        if e.raw_os_error() == Some(rustix::io::Errno::NOTDIR.raw_os_error()) =>
                    {
                        return Ok(Vec::new());
                    }
                    Err(OpenError::Io(e)) => {
                        return Err(object_store::Error::Generic {
                            store: STORE_NAME,
                            source: Box::new(e),
                        });
                    }
                };
                let mut out = Vec::new();
                let mut visited = HashSet::new();
                let mut first_io_err = None;
                self.collect_unix_dir(
                    root,
                    dir_fd,
                    &dir_path,
                    prefix,
                    &mut visited,
                    &mut out,
                    &mut first_io_err,
                    prefix,
                )?;
                if let Some(e) = first_io_err {
                    return Err(object_store::Error::Generic {
                        store: STORE_NAME,
                        source: Box::new(e),
                    });
                }
                Ok(out)
            }

            #[cfg(windows)]
            {
                self.collect_windows_dir(root, &fs_path, prefix)
            }

            #[cfg(all(not(unix), not(windows)))]
            {
                self.collect_non_unix_dir(root, &fs_path, prefix)
            }
        }

        fn list_with_delimiter_sync(
            &self,
            prefix: Option<&ObjectPath>,
        ) -> object_store::Result<ListResult> {
            let Some(prefix) = prefix else {
                return Err(self.outside_error(None));
            };
            let Some(root) = &self.opened else {
                return Err(self.outside_error(Some(prefix)));
            };
            let fs_path =
                object_path_to_fs(prefix).ok_or_else(|| self.outside_error(Some(prefix)))?;

            #[cfg(unix)]
            {
                use rustix::fs::Dir;
                use std::os::unix::ffi::OsStrExt;

                let (dir_fd, dir_path) = match root.open_dir_abs(&fs_path) {
                    Ok(pair) => pair,
                    Err(OpenError::OutsideSandbox) => return Err(self.outside_error(Some(prefix))),
                    Err(
                        OpenError::NotFound | OpenError::IsDirectory | OpenError::NotRegularFile,
                    ) => {
                        return Ok(ListResult {
                            common_prefixes: Vec::new(),
                            objects: Vec::new(),
                        });
                    }
                    Err(OpenError::Io(e))
                        if e.raw_os_error() == Some(rustix::io::Errno::NOTDIR.raw_os_error()) =>
                    {
                        return Ok(ListResult {
                            common_prefixes: Vec::new(),
                            objects: Vec::new(),
                        });
                    }
                    Err(OpenError::Io(e)) => {
                        return Err(object_store::Error::Generic {
                            store: STORE_NAME,
                            source: Box::new(e),
                        });
                    }
                };
                let mut common_prefixes = BTreeSet::new();
                let mut objects = Vec::new();
                let mut dir = Dir::new(dir_fd).map_err(|e| object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(io::Error::from(e)),
                })?;
                let mut names = Vec::new();
                while let Some(entry) = dir.read() {
                    let entry = entry.map_err(|e| object_store::Error::Generic {
                        store: STORE_NAME,
                        source: Box::new(io::Error::from(e)),
                    })?;
                    let name_bytes = entry.file_name().to_bytes();
                    if name_bytes == b"." || name_bytes == b".." {
                        continue;
                    }
                    names.push(OsString::from(std::ffi::OsStr::from_bytes(name_bytes)));
                }
                drop(dir);
                names.sort();

                let mut first_io_err: Option<io::Error> = None;
                for name in names {
                    let Some(name_str) = name.to_str() else {
                        continue;
                    };
                    let Some(child_loc) = join_segment(prefix, name_str) else {
                        continue;
                    };
                    let child_path = dir_path.join(&name);
                    match root.open_file_abs(&child_path) {
                        Ok(opened) => {
                            objects.push(convert_metadata(&opened.metadata, child_loc));
                        }
                        Err(OpenError::IsDirectory) => {
                            common_prefixes.insert(child_loc);
                        }
                        Err(OpenError::OutsideSandbox) => {
                            return Err(self.outside_error(Some(prefix)));
                        }
                        Err(OpenError::NotFound | OpenError::NotRegularFile) => continue,
                        Err(OpenError::Io(e)) if e.kind() == ErrorKind::PermissionDenied => {
                            continue;
                        }
                        Err(OpenError::Io(e)) => {
                            if first_io_err.is_none() {
                                first_io_err = Some(e);
                            }
                        }
                    }
                }
                if let Some(e) = first_io_err {
                    return Err(object_store::Error::Generic {
                        store: STORE_NAME,
                        source: Box::new(e),
                    });
                }
                Ok(ListResult {
                    common_prefixes: common_prefixes.into_iter().collect(),
                    objects,
                })
            }

            #[cfg(windows)]
            {
                self.list_with_delimiter_windows(root, &fs_path, prefix)
            }

            #[cfg(all(not(unix), not(windows)))]
            {
                self.list_with_delimiter_non_unix(root, &fs_path, prefix)
            }
        }

        #[cfg(unix)]
        #[expect(clippy::too_many_arguments)]
        fn collect_unix_dir(
            &self,
            root: &OpenedRoot,
            dir_fd: rustix::fd::OwnedFd,
            dir_path: &Path,
            current_prefix: &ObjectPath,
            visited: &mut HashSet<(u64, u64)>,
            out: &mut Vec<ObjectMeta>,
            first_io_err: &mut Option<io::Error>,
            root_prefix: &ObjectPath,
        ) -> object_store::Result<()> {
            use rustix::fs::{Dir, fstat};
            use std::os::unix::ffi::OsStrExt;

            let st = fstat(&dir_fd).map_err(|e| object_store::Error::Generic {
                store: STORE_NAME,
                source: Box::new(io::Error::from(e)),
            })?;
            #[allow(clippy::unnecessary_cast)]
            let key = (st.st_dev as u64, st.st_ino as u64);
            if !visited.insert(key) {
                return Ok(());
            }

            let mut dir = Dir::new(dir_fd).map_err(|e| object_store::Error::Generic {
                store: STORE_NAME,
                source: Box::new(io::Error::from(e)),
            })?;
            let mut names = Vec::new();
            while let Some(entry) = dir.read() {
                let entry = entry.map_err(|e| object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(io::Error::from(e)),
                })?;
                let name_bytes = entry.file_name().to_bytes();
                if name_bytes == b"." || name_bytes == b".." {
                    continue;
                }
                names.push(OsString::from(std::ffi::OsStr::from_bytes(name_bytes)));
            }
            drop(dir);
            names.sort();

            let mut subdirs = Vec::new();
            for name in names {
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                let Some(child_loc) = join_segment(current_prefix, name_str) else {
                    continue;
                };
                let child_path = dir_path.join(&name);
                match root.open_file_abs(&child_path) {
                    Ok(opened) => {
                        out.push(convert_metadata(&opened.metadata, child_loc));
                    }
                    Err(OpenError::IsDirectory) => {
                        subdirs.push((child_path, child_loc));
                    }
                    Err(OpenError::OutsideSandbox) => {
                        return Err(self.outside_error(Some(root_prefix)));
                    }
                    Err(OpenError::NotFound | OpenError::NotRegularFile) => continue,
                    Err(OpenError::Io(e)) if e.kind() == ErrorKind::PermissionDenied => continue,
                    Err(OpenError::Io(e)) => {
                        if first_io_err.is_none() {
                            *first_io_err = Some(e);
                        }
                    }
                }
            }

            for (sub_path, sub_loc) in subdirs {
                match root.open_dir_abs(&sub_path) {
                    Ok((sub_fd, sub_canon)) => {
                        self.collect_unix_dir(
                            root,
                            sub_fd,
                            &sub_canon,
                            &sub_loc,
                            visited,
                            out,
                            first_io_err,
                            root_prefix,
                        )?;
                    }
                    Err(OpenError::OutsideSandbox) => {
                        return Err(self.outside_error(Some(root_prefix)));
                    }
                    Err(
                        OpenError::NotFound | OpenError::IsDirectory | OpenError::NotRegularFile,
                    ) => continue,
                    Err(OpenError::Io(e))
                        if e.kind() == ErrorKind::PermissionDenied
                            || e.raw_os_error()
                                == Some(rustix::io::Errno::NOTDIR.raw_os_error()) =>
                    {
                        continue;
                    }
                    Err(OpenError::Io(e)) => {
                        if first_io_err.is_none() {
                            *first_io_err = Some(e);
                        }
                    }
                }
            }
            Ok(())
        }

        #[cfg(windows)]
        fn collect_windows_dir(
            &self,
            root: &OpenedRoot,
            dir_path: &Path,
            prefix: &ObjectPath,
        ) -> object_store::Result<Vec<ObjectMeta>> {
            let (top_handle, top_canon) = match root.open_dir_abs(dir_path) {
                Ok(pair) => pair,
                Err(OpenError::OutsideSandbox) => return Err(self.outside_error(Some(prefix))),
                Err(OpenError::NotFound | OpenError::IsDirectory | OpenError::NotRegularFile) => {
                    return Ok(Vec::new());
                }
                Err(OpenError::Io(e)) => {
                    return Err(object_store::Error::Generic {
                        store: STORE_NAME,
                        source: Box::new(e),
                    });
                }
            };

            let mut out = Vec::new();
            let mut visited = HashSet::new();
            let mut queue: VecDeque<(Option<File>, PathBuf, ObjectPath)> = VecDeque::new();
            let mut first_io_err: Option<io::Error> = None;
            queue.push_back((Some(top_handle), top_canon, prefix.clone()));

            while let Some((existing_handle, dir, cur_prefix)) = queue.pop_front() {
                let is_top = existing_handle.is_some();
                let (dir_handle, canon) = match existing_handle {
                    Some(handle) => (handle, dir),
                    None => match root.open_dir_abs(&dir) {
                        Ok(pair) => pair,
                        Err(OpenError::OutsideSandbox) => {
                            return Err(self.outside_error(Some(prefix)));
                        }
                        Err(
                            OpenError::NotFound
                            | OpenError::IsDirectory
                            | OpenError::NotRegularFile,
                        ) => continue,
                        Err(OpenError::Io(e)) if e.kind() == ErrorKind::PermissionDenied => {
                            continue;
                        }
                        Err(OpenError::Io(e)) => {
                            if first_io_err.is_none() {
                                first_io_err = Some(e);
                            }
                            continue;
                        }
                    },
                };
                if !visited.insert(canon.clone()) {
                    continue;
                }
                let mut names = match win_handle::read_dir_names_by_handle(&dir_handle) {
                    Ok(names) => names,
                    Err(e) if is_top => {
                        return Err(object_store::Error::Generic {
                            store: STORE_NAME,
                            source: Box::new(e),
                        });
                    }
                    Err(e)
                        if matches!(
                            e.kind(),
                            ErrorKind::NotFound | ErrorKind::PermissionDenied
                        ) =>
                    {
                        continue;
                    }
                    Err(e) => {
                        if first_io_err.is_none() {
                            first_io_err = Some(e);
                        }
                        continue;
                    }
                };
                drop(dir_handle);
                names.sort();

                for name in names {
                    let Some(name_str) = name.to_str() else {
                        continue;
                    };
                    let Some(child_loc) = join_segment(&cur_prefix, name_str) else {
                        continue;
                    };
                    let child = canon.join(&name);
                    match root.stat_file_abs(&child) {
                        Ok(opened) => {
                            out.push(convert_metadata(&opened.metadata, child_loc));
                        }
                        Err(OpenError::IsDirectory) => queue.push_back((None, child, child_loc)),
                        Err(OpenError::OutsideSandbox) => {
                            return Err(self.outside_error(Some(prefix)));
                        }
                        Err(OpenError::NotFound | OpenError::NotRegularFile) => continue,
                        Err(OpenError::Io(e)) if e.kind() == ErrorKind::PermissionDenied => {
                            continue;
                        }
                        Err(OpenError::Io(e)) => {
                            if first_io_err.is_none() {
                                first_io_err = Some(e);
                            }
                        }
                    }
                }
            }
            if let Some(e) = first_io_err {
                return Err(object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(e),
                });
            }
            Ok(out)
        }

        #[cfg(windows)]
        fn list_with_delimiter_windows(
            &self,
            root: &OpenedRoot,
            dir_path: &Path,
            prefix: &ObjectPath,
        ) -> object_store::Result<ListResult> {
            let (dir_handle, canon) = match root.open_dir_abs(dir_path) {
                Ok(pair) => pair,
                Err(OpenError::OutsideSandbox) => return Err(self.outside_error(Some(prefix))),
                Err(OpenError::NotFound | OpenError::IsDirectory | OpenError::NotRegularFile) => {
                    return Ok(ListResult {
                        common_prefixes: Vec::new(),
                        objects: Vec::new(),
                    });
                }
                Err(OpenError::Io(e)) => {
                    return Err(object_store::Error::Generic {
                        store: STORE_NAME,
                        source: Box::new(e),
                    });
                }
            };
            let mut common_prefixes = BTreeSet::new();
            let mut objects = Vec::new();
            let mut names = win_handle::read_dir_names_by_handle(&dir_handle).map_err(|e| {
                object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(e),
                }
            })?;
            drop(dir_handle);
            names.sort();

            let mut first_io_err: Option<io::Error> = None;
            for name in names {
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                let Some(child_loc) = join_segment(prefix, name_str) else {
                    continue;
                };
                let child = canon.join(&name);
                match root.stat_file_abs(&child) {
                    Ok(opened) => {
                        objects.push(convert_metadata(&opened.metadata, child_loc));
                    }
                    Err(OpenError::IsDirectory) => {
                        common_prefixes.insert(child_loc);
                    }
                    Err(OpenError::OutsideSandbox) => {
                        return Err(self.outside_error(Some(prefix)));
                    }
                    Err(OpenError::NotFound | OpenError::NotRegularFile) => continue,
                    Err(OpenError::Io(e)) if e.kind() == ErrorKind::PermissionDenied => continue,
                    Err(OpenError::Io(e)) => {
                        if first_io_err.is_none() {
                            first_io_err = Some(e);
                        }
                    }
                }
            }
            if let Some(e) = first_io_err {
                return Err(object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(e),
                });
            }
            Ok(ListResult {
                common_prefixes: common_prefixes.into_iter().collect(),
                objects,
            })
        }

        #[cfg(all(not(unix), not(windows)))]
        fn collect_non_unix_dir(
            &self,
            root: &OpenedRoot,
            dir_path: &Path,
            prefix: &ObjectPath,
        ) -> object_store::Result<Vec<ObjectMeta>> {
            let resolved = crate::sources::resolve_real(dir_path)
                .map_err(|()| self.outside_error(Some(prefix)))?;
            if !resolved.starts_with(&root.root_real) {
                return Err(self.outside_error(Some(prefix)));
            }
            let meta = match std::fs::metadata(&resolved) {
                Ok(meta) => meta,
                Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
                Err(e) => {
                    return Err(object_store::Error::Generic {
                        store: STORE_NAME,
                        source: Box::new(e),
                    });
                }
            };
            if !meta.is_dir() {
                return Ok(Vec::new());
            }
            let mut out = Vec::new();
            let mut visited = HashSet::new();
            let mut queue = VecDeque::new();
            let mut first_io_err: Option<io::Error> = None;
            queue.push_back((resolved, prefix.clone()));
            while let Some((dir, cur_prefix)) = queue.pop_front() {
                let canon = match std::fs::canonicalize(&dir) {
                    Ok(c) => strip_verbatim(&c),
                    Err(e) if e.kind() == ErrorKind::NotFound => continue,
                    Err(e) => {
                        if first_io_err.is_none() {
                            first_io_err = Some(e);
                        }
                        continue;
                    }
                };
                if !canon.starts_with(&root.root_real) {
                    return Err(self.outside_error(Some(prefix)));
                }
                if !visited.insert(canon.clone()) {
                    continue;
                }
                let entries = match std::fs::read_dir(&canon) {
                    Ok(e) => e,
                    Err(e)
                        if matches!(
                            e.kind(),
                            ErrorKind::NotFound
                                | ErrorKind::NotADirectory
                                | ErrorKind::PermissionDenied
                        ) =>
                    {
                        continue;
                    }
                    Err(e) => {
                        if first_io_err.is_none() {
                            first_io_err = Some(e);
                        }
                        continue;
                    }
                };
                let mut children = Vec::new();
                for entry in entries {
                    let entry = entry.map_err(|e| object_store::Error::Generic {
                        store: STORE_NAME,
                        source: Box::new(e),
                    })?;
                    children.push((entry.file_name(), entry.path()));
                }
                children.sort_by(|a, b| a.0.cmp(&b.0));

                for (name, child) in children {
                    let Some(name_str) = name.to_str() else {
                        continue;
                    };
                    let Some(child_loc) = join_segment(&cur_prefix, name_str) else {
                        continue;
                    };
                    match root.open_file_abs(&child) {
                        Ok(opened) => {
                            out.push(convert_metadata(&opened.metadata, child_loc));
                        }
                        Err(OpenError::IsDirectory) => queue.push_back((child, child_loc)),
                        Err(OpenError::OutsideSandbox) => {
                            return Err(self.outside_error(Some(prefix)));
                        }
                        Err(OpenError::NotFound | OpenError::NotRegularFile) => continue,
                        Err(OpenError::Io(e)) if e.kind() == ErrorKind::PermissionDenied => {
                            continue;
                        }
                        Err(OpenError::Io(e)) => {
                            if first_io_err.is_none() {
                                first_io_err = Some(e);
                            }
                        }
                    }
                }
            }
            if let Some(e) = first_io_err {
                return Err(object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(e),
                });
            }
            Ok(out)
        }

        #[cfg(all(not(unix), not(windows)))]
        fn list_with_delimiter_non_unix(
            &self,
            root: &OpenedRoot,
            dir_path: &Path,
            prefix: &ObjectPath,
        ) -> object_store::Result<ListResult> {
            let resolved = crate::sources::resolve_real(dir_path)
                .map_err(|()| self.outside_error(Some(prefix)))?;
            if !resolved.starts_with(&root.root_real) {
                return Err(self.outside_error(Some(prefix)));
            }
            let meta = match std::fs::metadata(&resolved) {
                Ok(meta) => meta,
                Err(e) if e.kind() == ErrorKind::NotFound => {
                    return Ok(ListResult {
                        common_prefixes: Vec::new(),
                        objects: Vec::new(),
                    });
                }
                Err(e) => {
                    return Err(object_store::Error::Generic {
                        store: STORE_NAME,
                        source: Box::new(e),
                    });
                }
            };
            if !meta.is_dir() {
                return Ok(ListResult {
                    common_prefixes: Vec::new(),
                    objects: Vec::new(),
                });
            }
            let canon = match std::fs::canonicalize(&resolved) {
                Ok(c) => strip_verbatim(&c),
                Err(e) if e.kind() == ErrorKind::NotFound => {
                    return Ok(ListResult {
                        common_prefixes: Vec::new(),
                        objects: Vec::new(),
                    });
                }
                Err(e) => {
                    return Err(object_store::Error::Generic {
                        store: STORE_NAME,
                        source: Box::new(e),
                    });
                }
            };
            if !canon.starts_with(&root.root_real) {
                return Err(self.outside_error(Some(prefix)));
            }
            let mut common_prefixes = BTreeSet::new();
            let mut objects = Vec::new();
            let entries = std::fs::read_dir(&canon).map_err(|e| object_store::Error::Generic {
                store: STORE_NAME,
                source: Box::new(e),
            })?;
            let mut children = Vec::new();
            for entry in entries {
                let entry = entry.map_err(|e| object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(e),
                })?;
                children.push((entry.file_name(), entry.path()));
            }
            children.sort_by(|a, b| a.0.cmp(&b.0));

            let mut first_io_err: Option<io::Error> = None;
            for (name, child) in children {
                let Some(name_str) = name.to_str() else {
                    continue;
                };
                let Some(child_loc) = join_segment(prefix, name_str) else {
                    continue;
                };
                match root.open_file_abs(&child) {
                    Ok(opened) => {
                        objects.push(convert_metadata(&opened.metadata, child_loc));
                    }
                    Err(OpenError::IsDirectory) => {
                        common_prefixes.insert(child_loc);
                    }
                    Err(OpenError::OutsideSandbox) => {
                        return Err(self.outside_error(Some(prefix)));
                    }
                    Err(OpenError::NotFound | OpenError::NotRegularFile) => continue,
                    Err(OpenError::Io(e)) if e.kind() == ErrorKind::PermissionDenied => continue,
                    Err(OpenError::Io(e)) => {
                        if first_io_err.is_none() {
                            first_io_err = Some(e);
                        }
                    }
                }
            }
            if let Some(e) = first_io_err {
                return Err(object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(e),
                });
            }
            Ok(ListResult {
                common_prefixes: common_prefixes.into_iter().collect(),
                objects,
            })
        }
    }

    #[async_trait]
    impl ObjectStore for SandboxedObjectStore {
        async fn put_opts(
            &self,
            _location: &ObjectPath,
            _payload: PutPayload,
            _opts: PutOptions,
        ) -> object_store::Result<PutResult> {
            Err(object_store::Error::NotImplemented {
                operation: "put_opts".into(),
                implementer: self.to_string(),
            })
        }

        async fn put_multipart_opts(
            &self,
            _location: &ObjectPath,
            _opts: PutMultipartOptions,
        ) -> object_store::Result<Box<dyn MultipartUpload>> {
            Err(object_store::Error::NotImplemented {
                operation: "put_multipart_opts".into(),
                implementer: self.to_string(),
            })
        }

        async fn get_opts(
            &self,
            location: &ObjectPath,
            options: GetOptions,
        ) -> object_store::Result<GetResult> {
            let store = self.clone();
            let location = location.clone();
            maybe_spawn_blocking(move || {
                let opened = store.open_location_sync(&location)?;
                let meta = convert_metadata(&opened.metadata, location);
                options.check_preconditions(&meta)?;

                let range = match options.range {
                    Some(r) => {
                        r.as_range(meta.size)
                            .map_err(|source| object_store::Error::Generic {
                                store: STORE_NAME,
                                source: Box::new(source),
                            })?
                    }
                    None => 0..meta.size,
                };

                let payload = if options.head {
                    GetResultPayload::Stream(futures::stream::empty().boxed())
                } else {
                    GetResultPayload::File(opened.file, opened.canonical_path)
                };

                Ok(GetResult {
                    payload,
                    meta,
                    range,
                    attributes: Attributes::default(),
                })
            })
            .await
        }

        async fn get_ranges(
            &self,
            location: &ObjectPath,
            ranges: &[Range<u64>],
        ) -> object_store::Result<Vec<Bytes>> {
            let store = self.clone();
            let location = location.clone();
            let ranges = ranges.to_vec();
            maybe_spawn_blocking(move || {
                let mut opened = store.open_location_sync(&location)?;
                ranges
                    .into_iter()
                    .map(|r| read_range(&mut opened.file, &opened.metadata, r))
                    .collect()
            })
            .await
        }

        fn delete_stream(
            &self,
            locations: BoxStream<'static, object_store::Result<ObjectPath>>,
        ) -> BoxStream<'static, object_store::Result<ObjectPath>> {
            let implementer = self.to_string();
            locations
                .map(move |_| {
                    Err(object_store::Error::NotImplemented {
                        operation: "delete_stream".into(),
                        implementer: implementer.clone(),
                    })
                })
                .boxed()
        }

        fn list(
            &self,
            prefix: Option<&ObjectPath>,
        ) -> BoxStream<'static, object_store::Result<ObjectMeta>> {
            let store = self.clone();
            let prefix = prefix.cloned();
            futures::stream::once(async move {
                maybe_spawn_blocking(move || store.list_sync(prefix.as_ref())).await
            })
            .flat_map(|res| match res {
                Ok(items) => futures::stream::iter(items.into_iter().map(Ok)).boxed(),
                Err(e) => futures::stream::once(async move { Err(e) }).boxed(),
            })
            .boxed()
        }

        async fn list_with_delimiter(
            &self,
            prefix: Option<&ObjectPath>,
        ) -> object_store::Result<ListResult> {
            let store = self.clone();
            let prefix = prefix.cloned();
            maybe_spawn_blocking(move || store.list_with_delimiter_sync(prefix.as_ref())).await
        }

        async fn copy_opts(
            &self,
            _from: &ObjectPath,
            _to: &ObjectPath,
            _options: CopyOptions,
        ) -> object_store::Result<()> {
            Err(object_store::Error::NotImplemented {
                operation: "copy_opts".into(),
                implementer: self.to_string(),
            })
        }

        async fn rename_opts(
            &self,
            _from: &ObjectPath,
            _to: &ObjectPath,
            _options: RenameOptions,
        ) -> object_store::Result<()> {
            Err(object_store::Error::NotImplemented {
                operation: "rename_opts".into(),
                implementer: self.to_string(),
            })
        }
    }

    /// Converts an `object_store::path::Path` from a `file://` URL to an absolute filesystem path
    /// without touching the disk or delegating to `LocalFileSystem`.
    fn object_path_to_fs(location: &ObjectPath) -> Option<PathBuf> {
        #[cfg(windows)]
        {
            let mut parts = location.parts();
            let first = parts.next()?;
            let drive = first.as_ref();
            let bytes = drive.as_bytes();
            if bytes.len() != 2 || !bytes[0].is_ascii_alphabetic() || bytes[1] != b':' {
                return None;
            }
            let mut path = PathBuf::from(format!("{drive}\\"));
            for part in parts {
                let s = part.as_ref();
                if s.is_empty() || s == "." || s == ".." || s.contains(['/', '\\', '\0', ':']) {
                    return None;
                }
                path.push(s);
            }
            Some(path)
        }
        #[cfg(not(windows))]
        {
            let mut path = PathBuf::from("/");
            for part in location.parts() {
                let s = part.as_ref();
                if s.is_empty() || s == "." || s == ".." || s.contains('/') || s.contains('\0') {
                    return None;
                }
                path.push(s);
            }
            Some(path)
        }
    }

    async fn maybe_spawn_blocking<F, T>(f: F) -> object_store::Result<T>
    where
        F: FnOnce() -> object_store::Result<T> + Send + 'static,
        T: Send + 'static,
    {
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => {
                handle
                    .spawn_blocking(f)
                    .await
                    .map_err(|source| object_store::Error::Generic {
                        store: STORE_NAME,
                        source: Box::new(source),
                    })?
            }
            Err(_) => f(),
        }
    }

    fn read_range(
        file: &mut File,
        metadata: &Metadata,
        range: Range<u64>,
    ) -> object_store::Result<Bytes> {
        if range.start > range.end {
            return Err(object_store::Error::Generic {
                store: STORE_NAME,
                source: io::Error::new(
                    ErrorKind::InvalidInput,
                    format!("invalid range {}..{}", range.start, range.end),
                )
                .into(),
            });
        }
        let requested = range.end - range.start;
        if requested == 0 {
            return Ok(Bytes::new());
        }
        let file_len = metadata.len();
        if range.end > file_len {
            return Err(object_store::Error::Generic {
                store: STORE_NAME,
                source: io::Error::new(
                    ErrorKind::UnexpectedEof,
                    format!(
                        "requested range {}..{} exceeds file length {file_len}",
                        range.start, range.end
                    ),
                )
                .into(),
            });
        }
        let len = usize::try_from(requested).map_err(|_| object_store::Error::Generic {
            store: STORE_NAME,
            source: io::Error::new(ErrorKind::InvalidInput, "range exceeds addressable memory")
                .into(),
        })?;
        let mut buf = vec![0u8; len];

        #[cfg(any(unix, windows))]
        {
            #[cfg(unix)]
            use std::os::unix::fs::FileExt;
            #[cfg(windows)]
            use std::os::windows::fs::FileExt;

            let mut slice = &mut buf[..];
            let mut offset = range.start;
            while !slice.is_empty() {
                #[cfg(unix)]
                let res = file.read_at(slice, offset);
                #[cfg(windows)]
                let res = file.seek_read(slice, offset);

                match res {
                    Ok(0) => break,
                    Ok(n) => {
                        slice = &mut slice[n..];
                        offset += n as u64;
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(source) => {
                        return Err(object_store::Error::Generic {
                            store: STORE_NAME,
                            source: Box::new(source),
                        });
                    }
                }
            }
            if !slice.is_empty() {
                let current_len = file.metadata().map(|m| m.len()).unwrap_or(file_len);
                return Err(object_store::Error::Generic {
                    store: STORE_NAME,
                    source: io::Error::new(
                        ErrorKind::UnexpectedEof,
                        format!(
                            "requested range {}..{} exceeds file length {current_len}",
                            range.start, range.end
                        ),
                    )
                    .into(),
                });
            }
        }

        #[cfg(all(not(unix), not(windows)))]
        {
            use std::io::{Read, Seek, SeekFrom};
            file.seek(SeekFrom::Start(range.start)).map_err(|source| {
                object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(source),
                }
            })?;
            file.read_exact(&mut buf)
                .map_err(|source| object_store::Error::Generic {
                    store: STORE_NAME,
                    source: Box::new(source),
                })?;
        }

        Ok(Bytes::from(buf))
    }

    fn convert_metadata(metadata: &Metadata, location: ObjectPath) -> ObjectMeta {
        let modified = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let last_modified: DateTime<Utc> = modified.into();
        ObjectMeta {
            location,
            last_modified,
            size: metadata.len(),
            e_tag: Some(get_etag(metadata)),
            version: None,
        }
    }

    fn get_etag(metadata: &Metadata) -> String {
        #[cfg(unix)]
        let inode = std::os::unix::fs::MetadataExt::ino(metadata);
        #[cfg(not(unix))]
        let inode = 0u64;

        let size = metadata.len();
        let mtime = metadata
            .modified()
            .ok()
            .and_then(|mtime| mtime.duration_since(SystemTime::UNIX_EPOCH).ok())
            .unwrap_or_default()
            .as_micros();
        format!("{inode:x}-{mtime:x}-{size:x}")
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use native::{
    OpenError, SandboxedObjectStore, is_symlink_or_junction, list_nearby_files_in_sandbox,
    open_in_sandbox,
};

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use std::error::Error;
    use std::path::Path;

    use datafusion::object_store::path::Path as ObjectPath;
    use datafusion::object_store::{ObjectStore, ObjectStoreExt};
    use futures::TryStreamExt;
    use tempfile::TempDir;

    use super::{
        OpenError, OutsideSandboxError, SandboxedObjectStore, list_nearby_files_in_sandbox,
    };
    use crate::sources::strip_verbatim;

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(f)
    }

    fn obj_path(path: &Path) -> ObjectPath {
        ObjectPath::from_absolute_path(strip_verbatim(path)).unwrap()
    }

    fn is_outside_sandbox(err: &datafusion::object_store::Error) -> bool {
        let mut cur: Option<&(dyn Error + 'static)> = Some(err);
        while let Some(e) = cur {
            if e.downcast_ref::<OutsideSandboxError>().is_some() {
                return true;
            }
            cur = e.source();
        }
        false
    }

    #[test]
    fn sandboxed_store_reads_valid_files_ranges_head_and_lists() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        let sub = root.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        let file = sub.join("report[2024].csv");
        let hashed = sub.join("run#1");
        std::fs::write(&file, b"abcdefghij").unwrap();
        std::fs::write(&hashed, b"12345").unwrap();

        let store = SandboxedObjectStore::new(&root);
        let loc = obj_path(&file);

        let meta = block_on(store.head(&loc)).unwrap();
        assert_eq!(meta.size, 10);
        assert!(meta.e_tag.is_some());

        let bytes = block_on(async { store.get(&loc).await.unwrap().bytes().await.unwrap() });
        assert_eq!(&bytes[..], b"abcdefghij");

        let range = block_on(store.get_range(&loc, 2..6)).unwrap();
        assert_eq!(&range[..], b"cdef");

        let ranges = block_on(store.get_ranges(&loc, &[0..3, 7..10, 4..4])).unwrap();
        assert_eq!(
            ranges.iter().map(|b| &b[..]).collect::<Vec<_>>(),
            vec![&b"abc"[..], &b"hij"[..], &b""[..]]
        );

        // Out-of-bounds huge range is rejected without allocating the requested size.
        assert!(block_on(store.get_ranges(&loc, &[0..10_000_000_000, 0..1])).is_err());

        // `#<digits>` filenames are readable (not rejected as `LocalFileSystem` staging paths).
        let hashed_loc = obj_path(&hashed);
        let hashed_bytes =
            block_on(async { store.get(&hashed_loc).await.unwrap().bytes().await.unwrap() });
        assert_eq!(&hashed_bytes[..], b"12345");

        // Directory targets report `IsDirectory` via `open_path` and `NotFound` via `head`/`get`.
        assert!(matches!(store.open_path(&sub), Err(OpenError::IsDirectory)));
        let sub_loc = obj_path(&sub);
        assert!(matches!(
            block_on(store.head(&sub_loc)),
            Err(datafusion::object_store::Error::NotFound { .. })
        ));
        assert!(matches!(
            block_on(store.get(&sub_loc)),
            Err(datafusion::object_store::Error::NotFound { .. })
        ));

        // `list` preserves literal filenames (`report[2024].csv`, `run#1`) so every listed
        // location round-trips back through `get` and `head`.
        let root_loc = obj_path(&root);
        let mut listed: Vec<_> = block_on(store.list(Some(&root_loc)).try_collect()).unwrap();
        listed.sort_by(|a, b| a.location.cmp(&b.location));
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].location, loc);
        assert_eq!(listed[1].location, hashed_loc);
        let round_trip = block_on(async {
            store
                .get(&listed[0].location)
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap()
        });
        assert_eq!(&round_trip[..], b"abcdefghij");

        let delim = block_on(store.list_with_delimiter(Some(&root_loc))).unwrap();
        assert!(delim.objects.is_empty());
        assert_eq!(delim.common_prefixes, vec![sub_loc]);

        // Sandboxed nearby-file listing returns regular files inside the root and empty outside.
        assert_eq!(
            list_nearby_files_in_sandbox(&root, &sub.join("missing.csv")),
            vec!["report[2024].csv".to_string(), "run#1".to_string()]
        );
        assert!(list_nearby_files_in_sandbox(&root, &dir.path().join("missing.csv")).is_empty());

        // Read-only store rejects mutations with `NotImplemented`.
        assert!(matches!(
            block_on(store.put(&loc, bytes::Bytes::from_static(b"x").into())),
            Err(datafusion::object_store::Error::NotImplemented { .. })
        ));
        assert!(matches!(
            block_on(store.delete(&loc)),
            Err(datafusion::object_store::Error::NotImplemented { .. })
        ));
        assert!(matches!(
            block_on(store.copy(&loc, &loc)),
            Err(datafusion::object_store::Error::NotImplemented { .. })
        ));
        assert!(matches!(
            block_on(store.rename(&loc, &loc)),
            Err(datafusion::object_store::Error::NotImplemented { .. })
        ));
    }

    #[test]
    fn sandboxed_store_rejects_inverted_ranges_and_if_match_precondition() {
        use datafusion::object_store::GetOptions;

        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir(&root).unwrap();
        let file = root.join("data.csv");
        std::fs::write(&file, b"abcdefghij").unwrap();

        let store = SandboxedObjectStore::new(&root);
        let loc = obj_path(&file);

        // Inverted range (`start > end`) fails with `Generic` wrapping `"invalid range"`.
        let inverted = std::ops::Range { start: 5, end: 2 };
        let range_err =
            block_on(store.get_ranges(&loc, std::slice::from_ref(&inverted))).unwrap_err();
        assert!(
            matches!(range_err, datafusion::object_store::Error::Generic { .. })
                && range_err.to_string().contains("invalid range 5..2"),
            "unexpected inverted-range error: {range_err:?}"
        );

        // Mismatched `if_match` fails with `Precondition`, while the live e_tag succeeds.
        let meta = block_on(store.head(&loc)).unwrap();
        let live_etag = meta.e_tag.expect("regular file has e_tag");
        let mismatch = block_on(store.get_opts(
            &loc,
            GetOptions {
                if_match: Some("wrong-etag".into()),
                ..GetOptions::default()
            },
        ))
        .unwrap_err();
        assert!(
            matches!(
                mismatch,
                datafusion::object_store::Error::Precondition { .. }
            ),
            "expected Precondition error, got {mismatch:?}"
        );

        let matched = block_on(async {
            store
                .get_opts(
                    &loc,
                    GetOptions {
                        if_match: Some(live_etag),
                        ..GetOptions::default()
                    },
                )
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap()
        });
        assert_eq!(&matched[..], b"abcdefghij");
    }

    #[test]
    fn sandboxed_store_rejects_paths_outside_root_and_missing_root() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        let root2 = dir.path().join("root2");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&root2).unwrap();
        let outside = dir.path().join("secret.csv");
        let sibling = root2.join("a.csv");
        std::fs::write(&outside, b"secret").unwrap();
        std::fs::write(&sibling, b"sibling").unwrap();

        let store = SandboxedObjectStore::new(&root);
        for target in [&outside, &sibling] {
            let loc = obj_path(target);
            assert!(is_outside_sandbox(&block_on(store.head(&loc)).unwrap_err()));
            assert!(is_outside_sandbox(&block_on(store.get(&loc)).unwrap_err()));
            assert!(is_outside_sandbox(
                &block_on(store.get_ranges(&loc, &[0..3, 3..6])).unwrap_err()
            ));
        }

        // Listing `None` (entire filesystem root) or outside prefix fails closed.
        let list_none: Result<Vec<_>, _> = block_on(store.list(None).try_collect());
        assert!(is_outside_sandbox(&list_none.unwrap_err()));
        assert!(is_outside_sandbox(
            &block_on(store.list_with_delimiter(None)).unwrap_err()
        ));
        let outside_prefix = obj_path(&root2);
        let list_outside: Result<Vec<_>, _> =
            block_on(store.list(Some(&outside_prefix)).try_collect());
        assert!(is_outside_sandbox(&list_outside.unwrap_err()));

        // A store built over a non-existent root fails closed on every operation.
        let missing_store = SandboxedObjectStore::new(&dir.path().join("does_not_exist"));
        let loc = obj_path(&outside);
        assert!(is_outside_sandbox(
            &block_on(missing_store.get(&loc)).unwrap_err()
        ));
    }

    #[cfg(unix)]
    #[test]
    fn sandboxed_store_rejects_escaping_symlinks_and_allows_inside_symlinks() {
        use std::os::unix::fs::symlink;

        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        let sub = root.join("sub");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir(&outside).unwrap();

        let inside_file = sub.join("inside.csv");
        let secret_file = outside.join("secret.csv");
        std::fs::write(&inside_file, b"inside-data").unwrap();
        std::fs::write(&secret_file, b"outside-secret").unwrap();

        // Inside symlinks (relative, absolute, climb-out-and-back file & dir links, and dangling).
        symlink("sub/inside.csv", root.join("ok_rel.csv")).unwrap();
        symlink(&inside_file, root.join("ok_abs.csv")).unwrap();
        symlink("../sub/inside.csv", sub.join("ok_parent.csv")).unwrap();
        symlink("../root/sub/inside.csv", root.join("ok_reenter_file.csv")).unwrap();
        symlink(
            "../../root/sub/inside.csv",
            sub.join("ok_reenter_nested.csv"),
        )
        .unwrap();
        symlink("../root/sub", root.join("ok_reenter_dir")).unwrap();
        symlink("sub/missing.csv", root.join("dangling_in.csv")).unwrap();

        // Escaping symlinks (relative leaf, absolute leaf, dangling leaf, directory symlink, and
        // climb-out-and-back followed by an escaping intermediate symlink + `..`).
        symlink("../outside/secret.csv", root.join("escape_rel.csv")).unwrap();
        symlink(&secret_file, root.join("escape_abs.csv")).unwrap();
        symlink("../outside/missing.csv", root.join("escape_dangling.csv")).unwrap();
        symlink(&outside, root.join("escape_dir")).unwrap();
        symlink(
            "../root/escape_dir/../sub/inside.csv",
            root.join("escape_reenter_via_dir.csv"),
        )
        .unwrap();
        // Relative symlink that steps into an unverified outside sibling before climbing back
        // (`../outside/../root/...`) must not be lexically collapsed.
        symlink(
            "../outside/../root/sub/inside.csv",
            root.join("escape_via_outside_bounce.csv"),
        )
        .unwrap();

        // Symlink loop inside root, named `aaa_*` so it sorts before `escape_*` to verify that
        // `OutsideSandboxError` is never masked by an earlier I/O error (`ELOOP`) during listing.
        symlink(root.join("aaa_loop_b.csv"), root.join("aaa_loop_a.csv")).unwrap();
        symlink(root.join("aaa_loop_a.csv"), root.join("aaa_loop_b.csv")).unwrap();

        let loop_only = root.join("loop_only");
        std::fs::create_dir(&loop_only).unwrap();
        symlink(loop_only.join("b.csv"), loop_only.join("a.csv")).unwrap();
        symlink(loop_only.join("a.csv"), loop_only.join("b.csv")).unwrap();

        let store = SandboxedObjectStore::new(&root);

        // Valid inside symlinks read cleanly (including relative symlinks climbing through the
        // parent of `root` and straight back inside `root`).
        for ok in [
            root.join("ok_rel.csv"),
            root.join("ok_abs.csv"),
            sub.join("ok_parent.csv"),
            root.join("ok_reenter_file.csv"),
            sub.join("ok_reenter_nested.csv"),
            root.join("ok_reenter_dir/inside.csv"),
        ] {
            let loc = obj_path(&ok);
            let bytes = block_on(async { store.get(&loc).await.unwrap().bytes().await.unwrap() });
            assert_eq!(&bytes[..], b"inside-data", "failed for {}", ok.display());
        }

        // Dangling symlink pointing inside root reports `NotFound`, not `OutsideSandboxError`.
        let dangling_in = obj_path(&root.join("dangling_in.csv"));
        assert!(matches!(
            block_on(store.head(&dangling_in)),
            Err(datafusion::object_store::Error::NotFound { .. })
        ));
        assert!(matches!(
            block_on(store.get(&dangling_in)),
            Err(datafusion::object_store::Error::NotFound { .. })
        ));

        // Nearby-file lookup under an escaping directory symlink returns empty (no leak).
        assert!(
            list_nearby_files_in_sandbox(&root, &root.join("escape_dir/missing.csv")).is_empty()
        );

        // Every escaping symlink fails with `OutsideSandboxError` at open time.
        for bad in [
            root.join("escape_rel.csv"),
            root.join("escape_abs.csv"),
            root.join("escape_dangling.csv"),
            root.join("escape_dir/secret.csv"),
            root.join("escape_reenter_via_dir.csv"),
            root.join("escape_via_outside_bounce.csv"),
        ] {
            let loc = obj_path(&bad);
            assert!(
                is_outside_sandbox(&block_on(store.head(&loc)).unwrap_err()),
                "head did not reject {}",
                bad.display()
            );
            assert!(
                is_outside_sandbox(&block_on(store.get(&loc)).unwrap_err()),
                "get did not reject {}",
                bad.display()
            );
            assert!(
                is_outside_sandbox(&block_on(store.get_ranges(&loc, &[0..2, 2..4])).unwrap_err()),
                "get_ranges did not reject {}",
                bad.display()
            );
        }

        // Symlink loop inside root fails with an IO error (ELOOP), not `OutsideSandboxError`.
        let loop_err = block_on(store.get(&obj_path(&root.join("aaa_loop_a.csv")))).unwrap_err();
        assert!(!is_outside_sandbox(&loop_err), "{loop_err:?}");

        // Listing a directory with only an internal symlink loop reports the IO error (ELOOP).
        let loop_only_loc = obj_path(&loop_only);
        let loop_list_err: Result<Vec<_>, _> =
            block_on(store.list(Some(&loop_only_loc)).try_collect());
        assert!(!is_outside_sandbox(&loop_list_err.unwrap_err()));

        // Listing a directory containing both an internal symlink loop and an escaping symlink
        // fails closed with `OutsideSandboxError` regardless of entry ordering.
        let root_loc = obj_path(&root);
        let list_res: Result<Vec<_>, _> = block_on(store.list(Some(&root_loc)).try_collect());
        assert!(is_outside_sandbox(&list_res.unwrap_err()));
        assert!(is_outside_sandbox(
            &block_on(store.list_with_delimiter(Some(&root_loc))).unwrap_err()
        ));
    }

    #[cfg(unix)]
    #[test]
    fn sandboxed_store_list_skips_unreadable_and_socket_siblings_without_failing_directory() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixListener;

        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        let locked_dir = root.join("locked_dir");
        std::fs::create_dir_all(&locked_dir).unwrap();
        let readable = root.join("ok.csv");
        let unreadable = root.join("locked.csv");
        let sock = root.join("s.sock");
        std::fs::write(&readable, b"a\n1\n").unwrap();
        std::fs::write(&unreadable, b"secret\n").unwrap();
        let _listener = UnixListener::bind(&sock).unwrap();
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o000)).unwrap();
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o000)).unwrap();

        // Restore permissions on drop so `TempDir` cleans up cleanly.
        struct Restore(std::path::PathBuf, u32);
        impl Drop for Restore {
            fn drop(&mut self) {
                let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(self.1));
            }
        }
        let _restore_file = Restore(unreadable.clone(), 0o644);
        let _restore_dir = Restore(locked_dir.clone(), 0o755);

        // Skip if running as root (where `0o000` is still readable).
        if std::fs::File::open(&unreadable).is_ok() {
            return;
        }

        let store = SandboxedObjectStore::new(&root);
        let root_loc = obj_path(&root);
        let ok_loc = obj_path(&readable);

        // Direct open of the socket is rejected as a non-regular file.
        assert!(matches!(
            store.open_path(&sock),
            Err(OpenError::NotRegularFile)
        ));

        let listed: Vec<_> = block_on(store.list(Some(&root_loc)).try_collect()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].location, ok_loc);

        let delim = block_on(store.list_with_delimiter(Some(&root_loc))).unwrap();
        assert_eq!(delim.objects.len(), 1);
        assert_eq!(delim.objects[0].location, ok_loc);
    }

    #[cfg(unix)]
    #[test]
    fn sandboxed_store_rejects_unix_fifo_without_blocking() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir(&root).unwrap();
        let regular = root.join("ok.csv");
        let fifo = root.join("pipe.csv");
        std::fs::write(&regular, b"a\n1\n").unwrap();

        let status = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("invoke mkfifo");
        assert!(status.success(), "mkfifo failed with {status}");

        let store = SandboxedObjectStore::new(&root);
        let fifo_loc = obj_path(&fifo);
        let root_loc = obj_path(&root);
        let ok_loc = obj_path(&regular);

        // `openat(..., O_NONBLOCK)` opens the FIFO without waiting for a writer, and the
        // `!metadata.is_file()` check rejects it immediately as `OpenError::NotRegularFile`.
        assert!(matches!(
            store.open_path(&fifo),
            Err(OpenError::NotRegularFile)
        ));

        for (op, err) in [
            ("get", block_on(store.get(&fifo_loc)).unwrap_err()),
            ("head", block_on(store.head(&fifo_loc)).unwrap_err()),
        ] {
            assert!(
                matches!(err, datafusion::object_store::Error::Generic { .. })
                    && err.to_string().contains("not a regular file"),
                "{op} on FIFO returned unexpected error: {err:?}"
            );
        }

        // `list` and `list_with_delimiter` skip FIFOs cleanly and return only regular files.
        let listed: Vec<_> = block_on(store.list(Some(&root_loc)).try_collect()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].location, ok_loc);

        let delim = block_on(store.list_with_delimiter(Some(&root_loc))).unwrap();
        assert_eq!(delim.objects.len(), 1);
        assert_eq!(delim.objects[0].location, ok_loc);
        assert!(delim.common_prefixes.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn sandboxed_store_symlink_race_never_reads_outside_file() {
        use std::os::unix::fs::symlink;
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, Ordering};

        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        let outside = dir.path().join("outside");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&outside).unwrap();

        let target = root.join("race.csv");
        let secret = outside.join("secret.csv");
        std::fs::write(&target, b"INSIDE").unwrap();
        std::fs::write(&secret, b"SECRET").unwrap();

        let store = SandboxedObjectStore::new(&root);
        let loc = obj_path(&target);

        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);
        let root_bg = root.clone();
        let secret_bg = secret.clone();
        let swapper = std::thread::spawn(move || {
            let tmp_file = root_bg.join(".tmp_file");
            let tmp_link = root_bg.join(".tmp_link");
            let dst = root_bg.join("race.csv");
            while !stop_bg.load(Ordering::Relaxed) {
                let _ = std::fs::remove_file(&tmp_link);
                let _ = symlink(&secret_bg, &tmp_link);
                let _ = std::fs::rename(&tmp_link, &dst);

                let _ = std::fs::write(&tmp_file, b"INSIDE");
                let _ = std::fs::rename(&tmp_file, &dst);
            }
        });

        for _ in 0..300 {
            match block_on(async {
                let res = store.get(&loc).await?;
                res.bytes().await
            }) {
                Ok(bytes) => assert_eq!(&bytes[..], b"INSIDE", "leaked outside bytes!"),
                Err(e) => assert!(
                    is_outside_sandbox(&e)
                        || matches!(e, datafusion::object_store::Error::NotFound { .. }),
                    "unexpected error during race: {e:?}"
                ),
            }
            match block_on(store.get_ranges(&loc, &[0..3, 3..6])) {
                Ok(chunks) => {
                    assert_eq!(&chunks[0][..], b"INS", "leaked outside bytes!");
                    assert_eq!(&chunks[1][..], b"IDE", "leaked outside bytes!");
                }
                Err(e) => assert!(
                    is_outside_sandbox(&e)
                        || matches!(e, datafusion::object_store::Error::NotFound { .. }),
                    "unexpected error during range race: {e:?}"
                ),
            }
        }

        stop.store(true, Ordering::Relaxed);
        swapper.join().unwrap();
    }

    #[test]
    fn reparse_tag_classification_distinguishes_links_from_storage_reparse_points() {
        use super::native::is_link_reparse_tag;

        // Symlinks and directory junctions / mount points are path-redirecting links.
        assert!(is_link_reparse_tag(0xA000_0003)); // IO_REPARSE_TAG_MOUNT_POINT
        assert!(is_link_reparse_tag(0xA000_000C)); // IO_REPARSE_TAG_SYMLINK

        // Transparent storage reparse points must NOT be treated as symlinks/junctions.
        assert!(!is_link_reparse_tag(0));
        assert!(!is_link_reparse_tag(0x9000_001A)); // IO_REPARSE_TAG_CLOUD
        assert!(!is_link_reparse_tag(0x9000_101A)); // IO_REPARSE_TAG_CLOUD_1
        assert!(!is_link_reparse_tag(0x9000_F01A)); // IO_REPARSE_TAG_CLOUD_F
        assert!(!is_link_reparse_tag(0x9000_001C)); // IO_REPARSE_TAG_PROJFS
        assert!(!is_link_reparse_tag(0x8000_0013)); // IO_REPARSE_TAG_DEDUP
        assert!(!is_link_reparse_tag(0x8000_0017)); // IO_REPARSE_TAG_WOF
        assert!(!is_link_reparse_tag(0x8000_001B)); // IO_REPARSE_TAG_APPEXECLINK
    }

    #[cfg(windows)]
    fn create_junction(link: &Path, target: &Path) -> std::io::Result<()> {
        let output = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()?;
        if output.status.success() {
            Ok(())
        } else {
            Err(std::io::Error::other(format!(
                "mklink /J {} -> {} failed: stdout={} stderr={}",
                link.display(),
                target.display(),
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            )))
        }
    }

    #[cfg(windows)]
    #[test]
    fn sandboxed_store_windows_rejects_escaping_junctions_and_allows_inside_junctions() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        let sub = root.join("sub");
        let loop_dir = root.join("loop_dir");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(&loop_dir).unwrap();
        std::fs::create_dir(&outside).unwrap();

        let inside_file = sub.join("inside.csv");
        let loop_file = loop_dir.join("ok.csv");
        let secret_file = outside.join("secret.csv");
        std::fs::write(&inside_file, b"inside-data").unwrap();
        std::fs::write(&loop_file, b"loop-ok").unwrap();
        std::fs::write(&secret_file, b"outside-secret").unwrap();

        // Inside directory junction, inside junction loop, and dangling inside junction.
        create_junction(&root.join("ok_junc"), &sub).unwrap();
        create_junction(&loop_dir.join("self_loop"), &loop_dir).unwrap();
        create_junction(&root.join("dangling_in_junc"), &root.join("missing_sub")).unwrap();

        // Escaping directory junctions (existing and dangling targets).
        create_junction(&root.join("escape_junc"), &outside).unwrap();
        create_junction(
            &root.join("escape_missing_junc"),
            &dir.path().join("outside_missing_dir"),
        )
        .unwrap();

        let store = SandboxedObjectStore::new(&root);

        // Inside junction reads cleanly via `get`, `head`, `get_ranges`, and `open_path`.
        let ok_path = root.join("ok_junc").join("inside.csv");
        let ok_loc = obj_path(&ok_path);
        assert_eq!(block_on(store.head(&ok_loc)).unwrap().size, 11);
        let bytes = block_on(async { store.get(&ok_loc).await.unwrap().bytes().await.unwrap() });
        assert_eq!(&bytes[..], b"inside-data");
        let chunks = block_on(store.get_ranges(&ok_loc, &[0..6, 7..11])).unwrap();
        assert_eq!(&chunks[0][..], b"inside");
        assert_eq!(&chunks[1][..], b"data");
        assert!(store.open_path(&ok_path).is_ok());

        // Opening an inside directory junction directly reports `IsDirectory`, while opening an
        // escaping directory junction reports `OutsideSandbox` (not `IsDirectory`).
        assert!(matches!(
            store.open_path(&root.join("ok_junc")),
            Err(OpenError::IsDirectory)
        ));
        assert!(matches!(
            store.open_path(&root.join("escape_junc")),
            Err(OpenError::OutsideSandbox)
        ));

        // Dangling junction pointing inside root reports `NotFound`, not `OutsideSandboxError`.
        let dangling_in = obj_path(&root.join("dangling_in_junc").join("a.csv"));
        assert!(matches!(
            block_on(store.head(&dangling_in)),
            Err(datafusion::object_store::Error::NotFound { .. })
        ));
        assert!(matches!(
            block_on(store.get(&dangling_in)),
            Err(datafusion::object_store::Error::NotFound { .. })
        ));

        // Nearby-file lookup under an escaping junction returns empty (no outside filename leak).
        assert!(
            list_nearby_files_in_sandbox(&root, &root.join("escape_junc").join("missing.csv"))
                .is_empty()
        );

        // Escaping junctions (existing file, missing file, dangling junction) fail with
        // `OutsideSandboxError`.
        for bad in [
            root.join("escape_junc").join("secret.csv"),
            root.join("escape_junc").join("missing.csv"),
            root.join("escape_missing_junc").join("a.csv"),
        ] {
            let loc = obj_path(&bad);
            assert!(
                is_outside_sandbox(&block_on(store.head(&loc)).unwrap_err()),
                "head did not reject {}",
                bad.display()
            );
            assert!(
                is_outside_sandbox(&block_on(store.get(&loc)).unwrap_err()),
                "get did not reject {}",
                bad.display()
            );
            assert!(
                is_outside_sandbox(&block_on(store.get_ranges(&loc, &[0..2, 2..4])).unwrap_err()),
                "get_ranges did not reject {}",
                bad.display()
            );
        }

        // Listing a directory with an inside junction cycle terminates without infinite recursion.
        let loop_loc = obj_path(&loop_dir);
        let listed_loop: Vec<_> = block_on(store.list(Some(&loop_loc)).try_collect()).unwrap();
        assert_eq!(listed_loop.len(), 1);
        assert_eq!(listed_loop[0].location, obj_path(&loop_file));

        // Listing `root` (which contains escaping junctions) fails closed with
        // `OutsideSandboxError`.
        let root_loc = obj_path(&root);
        let list_res: Result<Vec<_>, _> = block_on(store.list(Some(&root_loc)).try_collect());
        assert!(is_outside_sandbox(&list_res.unwrap_err()));
        assert!(is_outside_sandbox(
            &block_on(store.list_with_delimiter(Some(&root_loc))).unwrap_err()
        ));
    }

    #[cfg(windows)]
    #[test]
    fn sandboxed_store_windows_allows_non_symlink_wof_reparse_point() {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir(&root).unwrap();
        let file = root.join("wof_compressed.csv");

        // Write ~20 KiB of compressible data so NTFS WOF (`compact /c /exe:xpress4k /f`) attaches
        // a real non-symlink `IO_REPARSE_TAG_WOF` reparse point without needing admin privileges.
        // Reading the resulting file verifies that opening without `FILE_FLAG_OPEN_REPARSE_POINT`
        // transparently decompresses WOF data (the old `FILE_FLAG_OPEN_REPARSE_POINT` open failed
        // or returned empty raw `$DATA`). On Windows 10/11, `wof.sys` typically masks
        // `FILE_ATTRIBUTE_REPARSE_POINT` from `symlink_metadata`, so the attribute check below
        // runs opportunistically when the attribute is exposed.
        let mut body = String::from("id,payload\n");
        for i in 0..800 {
            body.push_str(&format!("{i},aaaaaaaaaaaaaaaaaaaaaaaa\n"));
        }
        std::fs::write(&file, &body).unwrap();

        let compact = std::process::Command::new("compact")
            .args(["/c", "/exe:xpress4k", "/f"])
            .arg(&file)
            .output();

        if let Ok(out) = compact
            && out.status.success()
        {
            let meta = std::fs::symlink_metadata(&file).unwrap();
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                assert!(
                    !super::is_symlink_or_junction(&file, &meta),
                    "WOF reparse point must not be classified as a symlink or junction"
                );
            }
        }

        let store = SandboxedObjectStore::new(&root);
        let loc = obj_path(&file);
        let bytes = block_on(async { store.get(&loc).await.unwrap().bytes().await.unwrap() });
        assert_eq!(&bytes[..], body.as_bytes());
        let head = block_on(store.head(&loc)).unwrap();
        assert_eq!(head.size, body.len() as u64);
    }

    #[cfg(windows)]
    #[test]
    fn sandboxed_store_windows_rejects_non_disk_device_handle() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir(&root).unwrap();

        let store = SandboxedObjectStore::new(&root);
        // Reserved DOS device name inside the sandbox directory must never open as a regular file.
        let err = store.open_path(&root.join("NUL")).unwrap_err();
        assert!(
            matches!(
                err,
                OpenError::NotRegularFile | OpenError::OutsideSandbox | OpenError::NotFound
            ),
            "unexpected error opening NUL: {err:?}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn sandboxed_store_windows_junction_double_swap_race_never_reads_outside_file() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::time::{Duration, Instant};

        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        let sub = root.join("sub");
        let outside = dir.path().join("outside");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir(&outside).unwrap();

        let target = sub.join("race.csv");
        let secret = outside.join("race.csv");
        std::fs::write(&target, b"INSIDE").unwrap();
        std::fs::write(&secret, b"SECRET").unwrap();

        let store = SandboxedObjectStore::new(&root);
        let loc = obj_path(&target);

        let stop = Arc::new(AtomicBool::new(false));
        let swaps = Arc::new(AtomicUsize::new(0));
        let stop_bg = Arc::clone(&stop);
        let swaps_bg = Arc::clone(&swaps);
        let sub_bg = sub.clone();
        let backup = root.join("sub_real_bak");
        let outside_bg = outside.clone();
        let swapper = std::thread::spawn(move || {
            while !stop_bg.load(Ordering::Relaxed) {
                if backup.exists() {
                    let _ = std::fs::remove_dir(&sub_bg);
                    let _ = std::fs::rename(&backup, &sub_bg);
                }
                if std::fs::rename(&sub_bg, &backup).is_ok() {
                    if create_junction(&sub_bg, &outside_bg).is_ok() {
                        swaps_bg.fetch_add(1, Ordering::Relaxed);
                        std::thread::yield_now();
                        let _ = std::fs::remove_dir(&sub_bg);
                    }
                    let _ = std::fs::rename(&backup, &sub_bg);
                } else {
                    std::thread::yield_now();
                }
            }
            if backup.exists() {
                let _ = std::fs::remove_dir(&sub_bg);
                let _ = std::fs::rename(&backup, &sub_bg);
            }
        });

        // Keep reading until both a minimum read count and multiple real junction swaps have
        // overlapped (with a wall-clock safety cap so slow CI machines stay bounded).
        let start = Instant::now();
        let mut reads = 0usize;
        while (reads < 80 || swaps.load(Ordering::Relaxed) < 6)
            && start.elapsed() < Duration::from_secs(5)
        {
            if let Ok(bytes) = block_on(async {
                let res = store.get(&loc).await?;
                res.bytes().await
            }) {
                assert_eq!(&bytes[..], b"INSIDE", "leaked outside bytes!");
            }
            if let Ok(chunks) = block_on(store.get_ranges(&loc, &[0..3, 3..6])) {
                assert_eq!(&chunks[0][..], b"INS", "leaked outside bytes!");
                assert_eq!(&chunks[1][..], b"IDE", "leaked outside bytes!");
            }
            reads += 1;
        }

        stop.store(true, Ordering::Relaxed);
        swapper.join().unwrap();
        assert!(
            swaps.load(Ordering::Relaxed) > 0,
            "swapper never completed a junction swap during the race test"
        );
    }

    #[cfg(windows)]
    #[test]
    fn sandboxed_store_windows_rejects_root_rename_and_replace() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("root");
        let moved = dir.path().join("root_moved");
        std::fs::create_dir(&root).unwrap();
        let file = root.join("a.csv");
        std::fs::write(&file, b"INSIDE").unwrap();

        let store = SandboxedObjectStore::new(&root);
        let loc = obj_path(&file);

        // If Windows allows renaming `root` while `root_handle` is open, replacing `root` with a
        // new directory must still fail with `OutsideSandboxError` because `root_handle` pins the
        // original directory.
        if std::fs::rename(&root, &moved).is_ok() {
            std::fs::create_dir(&root).unwrap();
            std::fs::write(&file, b"EVIL").unwrap();
            let err = block_on(store.get(&loc)).unwrap_err();
            assert!(
                is_outside_sandbox(&err),
                "expected OutsideSandboxError after root replacement, got {err:?}"
            );
        }
    }
}
