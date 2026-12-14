// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  isAllowedMarkdownHref,
  isAllowedMarkdownImageSrc,
  renderSanitizedMarkdown,
} from "../sanitizeMarkdown.ts";

describe("isAllowedMarkdownImageSrc", () => {
  it("allows raster data:image/ and blob: URIs only", () => {
    expect(
      isAllowedMarkdownImageSrc(
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      ),
    ).toBe(true);
    expect(
      isAllowedMarkdownImageSrc("data:image/jpeg;base64,/9j/4AAQSkZJRg=="),
    ).toBe(true);
    expect(
      isAllowedMarkdownImageSrc("data:image/webp;base64,UklGRh4AAABXRUJQ"),
    ).toBe(true);
    expect(
      isAllowedMarkdownImageSrc("blob:http://127.0.0.1:4317/abcdef-1234"),
    ).toBe(true);
  });

  it("blocks external http(s), protocol-relative, relative workspace paths, SVG, and non-image data URIs", () => {
    expect(isAllowedMarkdownImageSrc("https://evil.example/pixel.png")).toBe(
      false,
    );
    expect(isAllowedMarkdownImageSrc("http://evil.example/pixel.png")).toBe(
      false,
    );
    expect(isAllowedMarkdownImageSrc("  HTTPS://evil.example/pixel.png")).toBe(
      false,
    );
    expect(isAllowedMarkdownImageSrc("//evil.example/pixel.png")).toBe(false);
    expect(isAllowedMarkdownImageSrc("./chart.png")).toBe(false);
    expect(isAllowedMarkdownImageSrc("../data/secret.png")).toBe(false);
    expect(isAllowedMarkdownImageSrc("images/logo.png")).toBe(false);
    expect(isAllowedMarkdownImageSrc("/etc/passwd")).toBe(false);
    expect(
      isAllowedMarkdownImageSrc("data:image/svg+xml;base64,PHN2Zy8+"),
    ).toBe(false);
    expect(
      isAllowedMarkdownImageSrc(
        "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg'/>",
      ),
    ).toBe(false);
    expect(
      isAllowedMarkdownImageSrc("data:text/html,<script>alert(1)</script>"),
    ).toBe(false);
    expect(isAllowedMarkdownImageSrc("javascript:alert(1)")).toBe(false);
    expect(isAllowedMarkdownImageSrc("")).toBe(false);
    expect(isAllowedMarkdownImageSrc(null)).toBe(false);
  });
});

describe("isAllowedMarkdownHref", () => {
  it("allows http, https, mailto, and hash links and blocks javascript/data/file schemes", () => {
    expect(isAllowedMarkdownHref("https://datascript.dev")).toBe(true);
    expect(isAllowedMarkdownHref("http://127.0.0.1:8080")).toBe(true);
    expect(isAllowedMarkdownHref("mailto:team@example.com")).toBe(true);
    expect(isAllowedMarkdownHref("#section-2")).toBe(true);

    expect(isAllowedMarkdownHref("javascript:alert(1)")).toBe(false);
    expect(isAllowedMarkdownHref("java\tscript:alert(1)")).toBe(false);
    expect(isAllowedMarkdownHref("vbscript:msgbox(1)")).toBe(false);
    expect(
      isAllowedMarkdownHref("data:text/html,<script>alert(1)</script>"),
    ).toBe(false);
    expect(isAllowedMarkdownHref("file:///etc/passwd")).toBe(false);
  });
});

describe("renderSanitizedMarkdown", () => {
  it("renders GFM headings, prose, inline code, fenced code blocks, tables, task lists, and safe links", () => {
    const md = [
      "# Revenue Overview",
      "",
      "Check `orders.csv` and [docs](https://example.com/docs).",
      "",
      "- [x] Load data",
      "- [ ] Review totals",
      "",
      "| Region | Total |",
      "| --- | --- |",
      "| EMEA | 100 |",
      "",
      "```ds",
      "from 'orders.csv' | take 5",
      "```",
    ].join("\n");

    const html = renderSanitizedMarkdown(md);
    const container = document.createElement("div");
    container.innerHTML = html;

    expect(container.querySelector("h1")?.textContent).toBe("Revenue Overview");
    expect(container.querySelector("code")?.textContent).toBe("orders.csv");
    expect(container.querySelector("table th")?.textContent).toBe("Region");
    expect(container.querySelector("table td")?.textContent).toBe("EMEA");
    expect(container.querySelector("pre code.language-ds")?.textContent).toContain(
      "from 'orders.csv' | take 5",
    );

    const checkboxes = container.querySelectorAll('input[type="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    for (const cb of checkboxes) {
      expect(cb.hasAttribute("disabled")).toBe(true);
    }

    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/docs");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("blocks remote http(s), relative workspace, and data:image/svg+xml images while keeping data:image/png and blob: images", () => {
    const pngData =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const blobUrl = "blob:http://127.0.0.1:4317/test-blob";
    const md = [
      "![remote-https](https://tracker.example/pixel.png)",
      "![remote-http](http://tracker.example/pixel.gif)",
      "![relative-dot](./local.png)",
      "![relative-parent](../assets/chart.png)",
      "![relative-bare](images/photo.jpg)",
      "![root-rel](/static/logo.png)",
      "![svg-base64](data:image/svg+xml;base64,PHN2Zy8+)",
      '<img src="data:image/svg+xml;utf8,<svg xmlns=&quot;http://www.w3.org/2000/svg&quot;/>" />',
      '<img src="https://evil.example/raw.png" srcset="https://evil.example/2x.png 2x" />',
      '<img src="relative-raw.png" />',
      `<img src="${pngData}" srcset="https://evil.example/sneaky-2x.png 2x" />`,
      `![inline-blob](${blobUrl})`,
    ].join("\n\n");

    const html = renderSanitizedMarkdown(md);
    const container = document.createElement("div");
    container.innerHTML = html;

    const imgs = [...container.querySelectorAll("img")];
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute("src")).toBe(pngData);
    expect(imgs[0]?.hasAttribute("srcset")).toBe(false);
    expect(imgs[1]?.getAttribute("src")).toBe(blobUrl);
    expect(html).not.toContain("svg+xml");
    expect(html).not.toContain("tracker.example");
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("local.png");
    expect(html).not.toContain("relative-raw.png");
  });

  it("strips script tags, event handlers, iframes, SVGs, unsafe links, and non-checkbox inputs", () => {
    const hostile = [
      "# Safe heading",
      '<script>window.__pwned = true;</script>',
      '<img src="data:image/png;base64,AAAA" onerror="alert(1)" onclick="alert(2)">',
      '<a href="javascript:alert(1)">click me</a>',
      '<a href="java\tscript:alert(2)">obfuscated</a>',
      '<iframe src="https://evil.example"></iframe>',
      '<svg onload="alert(1)"><circle r="10"/></svg>',
      '<style>body { background: url(https://evil.example/bg.png); }</style>',
      '<input type="text" value="nope" />',
      '<video poster="https://evil.example/poster.png"></video>',
    ].join("\n\n");

    const html = renderSanitizedMarkdown(hostile);
    const container = document.createElement("div");
    container.innerHTML = html;

    expect(container.querySelector("h1")?.textContent).toBe("Safe heading");
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("style")).toBeNull();
    expect(container.querySelector("video")).toBeNull();
    expect(container.querySelector('input[type="text"]')).toBeNull();

    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img?.hasAttribute("onerror")).toBe(false);
    expect(img?.hasAttribute("onclick")).toBe(false);

    for (const a of container.querySelectorAll("a")) {
      expect(a.hasAttribute("href")).toBe(false);
    }
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("evil.example");
  });

  it("returns empty string for whitespace-only input", () => {
    expect(renderSanitizedMarkdown("   \n\t  ")).toBe("");
  });

  it("strips target and rel from mailto: and #anchor links while keeping href (M4-40)", () => {
    const md = [
      '<a href="mailto:team@example.com" target="_blank" rel="noopener noreferrer">Email us</a>',
      '<a href="#overview" target="_blank" rel="nofollow">Jump to overview</a>',
      "[Docs](https://example.com/docs)",
    ].join("\n\n");

    const html = renderSanitizedMarkdown(md);
    const container = document.createElement("div");
    container.innerHTML = html;

    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(3);

    expect(links[0]!.getAttribute("href")).toBe("mailto:team@example.com");
    expect(links[0]!.hasAttribute("target")).toBe(false);
    expect(links[0]!.hasAttribute("rel")).toBe(false);

    expect(links[1]!.getAttribute("href")).toBe("#overview");
    expect(links[1]!.hasAttribute("target")).toBe(false);
    expect(links[1]!.hasAttribute("rel")).toBe(false);

    expect(links[2]!.getAttribute("href")).toBe("https://example.com/docs");
    expect(links[2]!.getAttribute("target")).toBe("_blank");
    expect(links[2]!.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("strips arbitrary non-language-* classes while preserving valid language-* classes (M4-40)", () => {
    const md = [
      '<div class="evil-overlay fixed inset-0">Wrapped text</div>',
      '<code class="evil-badge language-ds-v2 another-bad-class language-sql">x</code>',
      '<span class="language-invalid!chars foo">plain</span>',
    ].join("\n\n");

    const html = renderSanitizedMarkdown(md);
    const container = document.createElement("div");
    container.innerHTML = html;

    const div = container.querySelector("div");
    expect(div?.textContent).toBe("Wrapped text");
    expect(div?.hasAttribute("class")).toBe(false);

    const code = container.querySelector("code");
    expect(code?.getAttribute("class")).toBe("language-ds-v2 language-sql");

    const span = container.querySelector("span");
    expect(span?.textContent).toBe("plain");
    expect(span?.hasAttribute("class")).toBe(false);
  });
});
