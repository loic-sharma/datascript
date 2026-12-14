// A trusted workspace: the server runs the full check, reading the data files.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import type { DataScriptApi } from '../../../src/extension';
import type { RunRecord } from '../../../src/run';
import {
  activate,
  captureMessages,
  codeLenses,
  focusTerminal,
  open,
  startRunAndWaitUntilDispatched,
  terminalNamed,
  updateServerSetting,
  waitForCodes,
  waitForFileWatcherRegistered,
  waitForTerminalClosed,
  write,
} from './helpers';

describe('in a trusted workspace', () => {
  let api: DataScriptApi;

  before(async () => {
    assert.equal(vscode.workspace.isTrusted, true);
    api = await activate();
  });

  it('starts the server with the full check', () => {
    assert.deepEqual(api.initializationOptions(), { syntaxOnly: false });
  });

  it('highlights and opens `.ds` files as DataScript', async () => {
    const document = await open('empty.ds', '');
    assert.equal(document.languageId, 'datascript');
  });

  it('opens `.dsnb` notebooks with diagnostics, completion, hover and Run without interfering with `.md` files', async () => {
    // A regular `.md` file stays Markdown and gets no DataScript diagnostics even with a `ds` block.
    const mdUri = write('readme.md', "# Notes\n\n```ds\nfrom 'orders.csv' | project amout\n```\n");
    const mdDoc = await vscode.workspace.openTextDocument(mdUri);
    await vscode.window.showTextDocument(mdDoc);
    assert.equal(mdDoc.languageId, 'markdown');

    // A `.dsnb` file opens as `datascript-notebook`, gets live diagnostics at exact `.dsnb` lines,
    // completion, hover, highlighting across cells, and Run CodeLenses inside `ds` fences.
    const nbUri = write(
      'analysis.dsnb',
      [
        '# Analysis',
        '',
        '```ds',
        "let big = from 'orders.csv' | where amount > 15",
        '```',
        '',
        '# Results',
        '',
        '```ds',
        'from big | project amout',
        '```',
        '',
      ].join('\n'),
    );
    const nbDoc = await vscode.workspace.openTextDocument(nbUri);
    const editor = await vscode.window.showTextDocument(nbDoc);
    assert.equal(nbDoc.languageId, 'datascript-notebook');

    // Waiting for `.dsnb` diagnostics also acts as an LSP round-trip barrier proving `readme.md`
    // (opened earlier) received no DataScript diagnostics.
    const [diag] = await waitForCodes(nbDoc.uri, ['DS1001']);
    assert.deepEqual(
      vscode.languages.getDiagnostics(mdDoc.uri).filter((d) => d.source === 'datascript'),
      [],
    );
    assert.equal(diag.range.start.line, 9);
    assert.equal(diag.range.start.character, 19);

    // Syntax tokens in real VS Code: embedded DataScript inside the first `|` fence AND Markdown
    // heading after the closing fence (no `#pipe` leak).
    const tokens = await vscode.commands.executeCommand<Array<{ c: string; t: string }>>(
      '_workbench.captureSyntaxTokens',
      nbDoc.uri,
    );
    assert.ok(tokens && tokens.length > 0, 'TextMate tokens captured for `.dsnb`');
    const resultsHeading = tokens.find((token) => token.c.includes('Results'))?.t ?? '';
    assert.match(resultsHeading, /\bmarkup\.heading\b/, `got scope: ${resultsHeading}`);
    assert.doesNotMatch(
      resultsHeading,
      /\bmeta\.embedded\.block\.datascript\b/,
      `leaked scope: ${resultsHeading}`,
    );

    // Completion inside the second `ds` fence offers columns from cell 1's `big` table.
    const completions = await vscode.commands.executeCommand<vscode.CompletionList>(
      'vscode.executeCompletionItemProvider',
      nbDoc.uri,
      new vscode.Position(9, 24),
    );
    assert.ok(
      completions?.items.some((item) => item.label === 'amount'),
      `expected \`amount\` in notebook completions`,
    );

    // Hover on `big` on line 9 shows the tabular `let` from cell 1 with exact `.dsnb` range.
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      'vscode.executeHoverProvider',
      nbDoc.uri,
      new vscode.Position(9, 6),
    );
    assert.ok(hovers && hovers.length > 0, 'hover returned inside ds fence');
    const hoverText = hovers[0].contents
      .map((c) => (typeof c === 'string' ? c : c.value))
      .join('\n');
    assert.match(hoverText, /\bbig\b/);
    assert.match(hoverText, /\bamount\b/);
    assert.deepEqual(
      [
        hovers[0].range?.start.line,
        hovers[0].range?.start.character,
        hovers[0].range?.end.character,
      ],
      [9, 5, 8],
    );

    // Fix `amout` -> `amount` and verify diagnostics clear and Run executes the notebook in the panel.
    await editor.edit((edit) => edit.replace(new vscode.Range(9, 19, 9, 24), 'amount'));
    await waitForCodes(nbDoc.uri, []);
    const lenses = await codeLenses(nbDoc.uri);
    assert.equal(lenses.length, 1);
    assert.equal(lenses[0].range.start.line, 9);
    const record = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
    assert.equal(record.outcome, 'ok');
    assert.equal(record.target, 'panel');
    assert.equal(record.arrowResult?.results?.[0]?.rows, 1);
    const rendered = await api.waitForPanelRender(record.runId, (s) => s.status === 'done');
    assert.equal(rendered.activeView, 'grid');
    assert.deepEqual(rendered.gridColumnNames, ['amount']);
    assert.equal(rendered.decodedRows, 1);
    assert.match(rendered.singleResultStatusText ?? '', /1 row.*1 source/);
  });

  it('shows diagnostics from the server, schema errors included', async () => {
    const document = await open('query.ds', "from 'orders.csv'\n| summarize total = sum(amout)\n");
    const [diagnostic] = await waitForCodes(document.uri, ['DS1001']);
    assert.match(diagnostic.message, /^unknown column `amout`/);
    assert.equal(diagnostic.severity, vscode.DiagnosticSeverity.Error);
    assert.equal(diagnostic.source, 'datascript');
    assert.deepEqual(
      [diagnostic.range.start.line, diagnostic.range.start.character, diagnostic.range.end.character],
      [1, 24, 29],
    );
    const code = diagnostic.code as { value: string; target: vscode.Uri };
    assert.match(code.target.toString(), /DIAGNOSTICS\.md/);

    // Fixing it as the user would clears it.
    const editor = await vscode.window.showTextDocument(document);
    await editor.edit((edit) => edit.replace(new vscode.Range(1, 24, 1, 29), 'amount'));
    await waitForCodes(document.uri, []);
  });

  it('shows syntax errors and warnings', async () => {
    const document = await open(
      'mixed.ds',
      "from 'orders.csv' | where amount = 10 | sort by order_id | take 1\n",
    );
    await waitForCodes(document.uri, ['DS0110', 'DS2103']);
  });

  it('serves definition, references, rename, codeAction, documentSymbol, signatureHelp, and semanticTokens on `.ds` files', async () => {
    const document = await open(
      'providers.ds',
      "let big = from 'orders.csv' | where amount = 10;\nfrom big | summarize total = sum(amount)\n",
    );
    const [diag] = await waitForCodes(document.uri, ['DS0110']);

    // Definition of `big` on line 1 jumps to `let big` on line 0.
    const defs = await vscode.commands.executeCommand<vscode.Location[]>(
      'vscode.executeDefinitionProvider',
      document.uri,
      new vscode.Position(1, 6),
    );
    assert.ok(defs && defs.length === 1, `expected 1 definition, got ${JSON.stringify(defs)}`);
    assert.equal(defs[0].range.start.line, 0);
    assert.equal(defs[0].range.start.character, 4);

    // References to `big` include both the declaration and the use.
    const refs = await vscode.commands.executeCommand<vscode.Location[]>(
      'vscode.executeReferenceProvider',
      document.uri,
      new vscode.Position(0, 5),
    );
    assert.ok(refs && refs.length >= 2, `expected >= 2 references, got ${refs?.length}`);
    assert.ok(refs.some((r) => r.range.start.line === 0 && r.range.start.character === 4));
    assert.ok(refs.some((r) => r.range.start.line === 1 && r.range.start.character === 5));

    // Rename `big` -> `large` edits both declaration and reference.
    const renameEdit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      'vscode.executeDocumentRenameProvider',
      document.uri,
      new vscode.Position(1, 6),
      'large',
    );
    assert.ok(renameEdit, 'rename returned a WorkspaceEdit');
    const edits = renameEdit.get(document.uri);
    assert.equal(edits.length, 2);
    assert.ok(edits.every((e) => e.newText === 'large'));

    // CodeAction on DS0110 (`=`) offers a quick fix replacing `=` with `==`.
    const actions = await vscode.commands.executeCommand<Array<vscode.CodeAction | vscode.Command>>(
      'vscode.executeCodeActionProvider',
      document.uri,
      diag.range,
    );
    const quickFix = actions?.find(
      (a): a is vscode.CodeAction => 'edit' in a && Boolean(a.edit),
    );
    assert.ok(quickFix, `expected a quick-fix CodeAction, got ${JSON.stringify(actions)}`);
    const fixEdits = quickFix.edit?.get(document.uri) ?? [];
    assert.ok(fixEdits.some((e) => e.newText === '=='));

    // DocumentSymbol lists `big`.
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider',
      document.uri,
    );
    assert.ok(
      symbols?.some((s) => s.name === 'big'),
      `expected symbol \`big\`, got ${JSON.stringify(symbols?.map((s) => s.name))}`,
    );

    // SignatureHelp inside `sum(amount)` returns `sum`'s signature.
    const sigHelp = await vscode.commands.executeCommand<vscode.SignatureHelp>(
      'vscode.executeSignatureHelpProvider',
      document.uri,
      new vscode.Position(1, 35),
    );
    assert.ok(
      sigHelp && sigHelp.signatures.some((s) => /\bsum\s*\(/.test(s.label)),
      `expected sum(...) signature help, got ${JSON.stringify(sigHelp?.signatures.map((s) => s.label))}`,
    );

    // SemanticTokens returns non-empty token data.
    const semTokens = await vscode.commands.executeCommand<vscode.SemanticTokens>(
      'vscode.provideDocumentSemanticTokens',
      document.uri,
    );
    assert.ok(semTokens && semTokens.data.length > 0, 'expected non-empty semantic tokens');
  });

  it('shows diagnostics for an untitled document, reading files in the workspace folder', async () => {
    const document = await vscode.workspace.openTextDocument({
      language: 'datascript',
      content: "from 'orders.csv' | project amout\n",
    });
    await vscode.window.showTextDocument(document);
    assert.equal(document.uri.scheme, 'untitled');
    try {
      const [diagnostic] = await waitForCodes(document.uri, ['DS1001']);
      assert.match(diagnostic.message, /^unknown column `amout`/);
    } finally {
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  it('checks again when a data file changes on disk', async () => {
    // The server registers a file watcher with the client asynchronously in `initialized` (D-052).
    await waitForFileWatcherRegistered(api);
    const document = await open('watch.ds', "from 'regions.csv' | project region\n");
    await waitForCodes(document.uri, ['DS3001']);
    write('regions.csv', 'id,region\n1,eu\n');
    await waitForCodes(document.uri, []);
    write('regions.csv', 'id,area\n1,eu\n');
    await waitForCodes(document.uri, ['DS1001']);
  });

  it('restarts the server on request', async () => {
    const before = api.client();
    await vscode.commands.executeCommand('datascript.restartServer');
    await api.ready();
    assert.ok(api.client());
    assert.notEqual(api.client(), before);
    const document = await open('after-restart.ds', "from 'orders.csv' | project amout\n");
    await waitForCodes(document.uri, ['DS1001']);
  });

  it('restarts the server when a datascript.server setting changes', async () => {
    const before = api.client();
    assert.ok(before);
    try {
      await updateServerSetting(api, 'extraArgs', ['--color', 'never']);
      assert.ok(api.client());
      assert.notEqual(api.client(), before);
      const document = await open('after-config.ds', "from 'orders.csv' | project amout\n");
      await waitForCodes(document.uri, ['DS1001']);
    } finally {
      await updateServerSetting(api, 'extraArgs', undefined);
    }
    assert.ok(api.client(), 'server restarts after restoring datascript.server.extraArgs');
  });

  it('reports start failure for an invalid server path while highlighting still works', async () => {
    try {
      const errors = await captureMessages('showErrorMessage', async () => {
        await updateServerSetting(api, 'path', './no-such-ds-binary');
      });
      assert.equal(api.client(), undefined);
      assert.equal(api.initializationOptions(), undefined);
      const report = errors.find((e) => e.message.startsWith('DataScript: cannot find'));
      assert.ok(
        report,
        `expected reportStartFailure notification, got: ${JSON.stringify(errors)}`,
      );
      assert.match(report.message, /no-such-ds-binary/);
      assert.match(report.message, /Highlighting works without it\./);
      assert.deepEqual(report.items, ['Open Settings', 'Show Log']);

      // Highlighting (TextMate grammar) does not depend on the language server.
      const document = await open('no-server.ds', "from 'orders.csv' | where amount > 10\n");
      assert.equal(document.languageId, 'datascript');
      const tokens = await vscode.commands.executeCommand<Array<{ c: string; t: string }>>(
        '_workbench.captureSyntaxTokens',
        document.uri,
      );
      assert.ok(tokens && tokens.length > 0, 'TextMate tokens captured without a running server');
      const scopeOf = (text: string) => tokens.find((token) => token.c === text)?.t ?? '';
      assert.match(scopeOf('from'), /\bkeyword\./);
      assert.match(scopeOf('orders.csv'), /\bstring\.quoted\./);
      assert.match(scopeOf('where'), /\bkeyword\.control\.operator\./);
      assert.match(scopeOf('10'), /\bconstant\.numeric\./);
    } finally {
      await updateServerSetting(api, 'path', undefined);
    }
    assert.ok(api.client(), 'server restarts after restoring datascript.server.path');
  });

  it('says the server is stopped when running the statement at the cursor without it', async () => {
    const document = await open('stopped.ds', "from 'orders.csv' | count\n");
    await waitForCodes(document.uri, []);
    try {
      await captureMessages('showErrorMessage', async () => {
        await updateServerSetting(api, 'path', './no-such-ds-binary');
      });
      assert.equal(api.client(), undefined);
      const editor = await vscode.window.showTextDocument(document);
      editor.selection = new vscode.Selection(0, 5, 0, 5);
      const previous = api.lastRun();
      // The cursor is in a query, but there is no server to run it (or to find it with): the
      // user hears that, not "Put the cursor in a query statement".
      const infos = await captureMessages('showInformationMessage', async () => {
        const errors = await captureMessages('showErrorMessage', async () => {
          assert.equal(await vscode.commands.executeCommand('datascript.runStatement'), undefined);
          assert.equal(await vscode.commands.executeCommand('datascript.runFile'), undefined);
        });
        const stopped = 'DataScript: the language server is not running, so nothing can run.';
        assert.deepEqual(
          errors.map((m) => m.message),
          [stopped, stopped],
        );
      });
      assert.deepEqual(infos, []);
      assert.equal(api.lastRun(), previous);
    } finally {
      await updateServerSetting(api, 'path', undefined);
    }
    assert.ok(api.client(), 'server restarts after restoring datascript.server.path');
  });

  describe('Run', () => {
    const program =
      "let big = from 'orders.csv' | where amount > 15;\n" +
      "from 'orders.csv' | count;\n" +
      'from big | project order_id\n';

    describe('results panel (default)', () => {
      it('renders a virtualized grid with single-result status in the panel', async () => {
        const document = await open('panel-grid.ds', "from 'orders.csv' | sort by order_id asc\n");
        await waitForCodes(document.uri, []);
        const record = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(record.target, 'panel');
        assert.equal(record.outcome, 'ok');
        assert.equal(api.isPanelOpen(), true);
        const summary = await api.waitForPanelRender(record.runId, (s) => s.status === 'done');
        assert.equal(summary.activeView, 'grid');
        assert.equal(summary.resultCount, 1);
        assert.equal(summary.decodedRows, 2);
        assert.deepEqual(summary.gridColumnNames, ['order_id', 'customer_id', 'amount']);
        assert.equal(summary.truncated, false);
        assert.match(summary.singleResultStatusText ?? '', /2 rows.*1 source/);
        assert.deepEqual(summary.diagnosticCodes, []);
        assert.deepEqual(api.lastRun(), record);
      });

      it('renders an ECharts canvas for `render` queries without emitting DS5001', async () => {
        const document = await open(
          'panel-chart.ds',
          "from 'orders.csv' | project customer_id, amount | sort by customer_id asc | render barchart with (title = \"Sales\")\n",
        );
        await waitForCodes(document.uri, []);
        const record = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(record.target, 'panel');
        assert.equal(record.outcome, 'ok');
        const summary = await api.waitForPanelRender(
          record.runId,
          (s) => s.status === 'done' && s.hasChartCanvas,
        );
        assert.equal(summary.activeView, 'chart');
        assert.equal(summary.renderKind, 'barchart');
        assert.equal(summary.hasChartCanvas, true);
        assert.deepEqual(summary.diagnosticCodes, []);
      });

      it('shows compact sub-tabs for multi-statement runs and supports single-statement CodeLens', async () => {
        const multi =
          "from 'orders.csv' | count;\n" +
          "from 'orders.csv' | project customer_id, amount | render barchart with (title = \"By Customer\")\n";
        const document = await open('panel-multi.ds', multi);
        await waitForCodes(document.uri, []);
        const whole = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(whole.outcome, 'ok');
        const wholeSummary = await api.waitForPanelRender(whole.runId, (s) => s.status === 'done');
        assert.equal(wholeSummary.resultCount, 2);
        assert.deepEqual(wholeSummary.subTabTitles, ['Result 1', 'By Customer']);
        assert.equal(wholeSummary.activeView, 'grid');

        const [, , second] = await codeLenses(document.uri);
        const cmd = second.command!;
        const single = (await vscode.commands.executeCommand(
          cmd.command,
          ...(cmd.arguments ?? []),
        )) as RunRecord;
        assert.equal(single.outcome, 'ok');
        assert.equal(single.statement, 2);
        const singleSummary = await api.waitForPanelRender(
          single.runId,
          (s) => s.status === 'done' && s.hasChartCanvas,
        );
        assert.equal(singleSummary.resultCount, 1);
        assert.equal(singleSummary.activeView, 'chart');
        assert.equal(singleSummary.renderKind, 'barchart');
      });

      it('truncates large results according to datascript.run.panelMaxRows with DS4060', async () => {
        write('panel-many.csv', 'n\n1\n2\n3\n4\n5\n');
        const document = await open('panel-trunc.ds', "from 'panel-many.csv' | sort by n asc\n");
        await waitForCodes(document.uri, []);
        const config = vscode.workspace.getConfiguration('datascript.run');
        await config.update('panelMaxRows', 2, vscode.ConfigurationTarget.Workspace);
        try {
          const record = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
          assert.equal(record.outcome, 'ok');
          const summary = await api.waitForPanelRender(record.runId, (s) => s.status === 'done');
          assert.equal(summary.decodedRows, 2);
          assert.equal(summary.truncated, true);
          assert.equal(summary.rowLimit, 2);
          assert.match(summary.truncationText ?? '', /Showing first 2 rows/);
          assert.deepEqual(summary.diagnosticCodes, ['DS4060']);

          // Updating `datascript.run.panelMaxRows` while the panel is open pushes `rowLimitChanged`
          // to the webview without needing to re-run.
          await config.update('panelMaxRows', 5_000, vscode.ConfigurationTarget.Workspace);
          const synced = await api.waitForPanelRender(record.runId, (s) => s.rowLimit === 5_000);
          assert.equal(synced.rowLimit, 5_000);
        } finally {
          await config.update('panelMaxRows', undefined, vscode.ConfigurationTarget.Workspace);
        }
      });

      it('shows compile errors and runtime errors as diagnostic cards and publishes runtime diagnostics', async () => {
        const bad = await open('panel-compile-err.ds', "from 'orders.csv' | project amout\n");
        await waitForCodes(bad.uri, ['DS1001']);
        const failed = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(failed.outcome, 'failed');
        const badSummary = await api.waitForPanelRender(failed.runId, (s) => s.status === 'error');
        assert.deepEqual(badSummary.diagnosticCodes, ['DS1001']);

        write('panel-big.csv', 'x\n1\n10000\n');
        const rt = await open(
          'panel-overflow.ds',
          "from 'panel-big.csv' | extend y = x * 1000000000000000\n",
        );
        await waitForCodes(rt.uri, []);
        const rtRecord = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(rtRecord.outcome, 'failed');
        const rtSummary = await api.waitForPanelRender(rtRecord.runId, (s) => s.status === 'error');
        assert.deepEqual(rtSummary.diagnosticCodes, ['DS4003']);
        await waitForCodes(rt.uri, ['DS4003']);

        const editor = await vscode.window.showTextDocument(rt);
        await editor.edit((edit) => edit.replace(new vscode.Range(0, 38, 0, 54), '2'));
        await waitForCodes(rt.uri, []);
      });

      it('runs unsaved edits in the results panel without saving to disk', async () => {
        const document = await open('panel-unsaved.ds', "from 'orders.csv' | take 1\n");
        const editor = await vscode.window.showTextDocument(document);
        await waitForCodes(document.uri, []);

        await editor.edit((edit) => edit.replace(new vscode.Range(0, 25, 0, 26), '2'));
        assert.equal(document.isDirty, true);

        const record = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(record.outcome, 'ok');
        const summary = await api.waitForPanelRender(record.runId, (s) => s.status === 'done');
        assert.equal(summary.decodedRows, 2);
        assert.equal(
          fs.readFileSync(document.uri.fsPath, 'utf8'),
          "from 'orders.csv' | take 1\n",
        );
      });

      describe('cancellation', () => {
        const slow = "from 'panel-huge.csv' | summarize n = count() by k = x % 1000 | sort by k\n";

        before(() => {
          const rows = Array.from({ length: 3_000_000 }, (_, i) => i).join('\n');
          write('panel-huge.csv', `x\n${rows}\n`);
        });

        it('cancels a panel run via datascript.cancelRun', async () => {
          const document = await open('panel-cancel.ds', slow);
          const { run: running } = await startRunAndWaitUntilDispatched(api, document.uri, () =>
            vscode.commands.executeCommand('datascript.runFile', document.uri.toString()),
          );
          await vscode.commands.executeCommand('datascript.cancelRun');
          const record = (await running) as RunRecord;
          assert.equal(record.outcome, 'cancelled');
          const summary = await api.waitForPanelRender(record.runId, (s) => s.status === 'cancelled');
          assert.equal(summary.status, 'cancelled');
        });

        it('cancels a panel run when the results panel is closed and reopens cleanly later', async () => {
          const document = await open('panel-close.ds', slow);
          const { run: running } = await startRunAndWaitUntilDispatched(api, document.uri, () =>
            vscode.commands.executeCommand('datascript.runFile', document.uri.toString()),
          );
          api.closePanel();
          const record = (await running) as RunRecord;
          assert.equal(record.outcome, 'cancelled');
          assert.equal(api.isPanelOpen(), false);

          const followUp = await open('panel-reopen.ds', "from 'orders.csv' | count\n");
          const ok = (await vscode.commands.executeCommand(
            'datascript.runFile',
            followUp.uri.toString(),
          )) as RunRecord;
          assert.equal(ok.outcome, 'ok');
          assert.equal(api.isPanelOpen(), true);
          const summary = await api.waitForPanelRender(ok.runId, (s) => s.status === 'done');
          assert.equal(summary.decodedRows, 1);
        });

        it('cancels the previous panel run of a document when it runs again', async () => {
          const document = await open('panel-again.ds', slow);
          const { run: first } = await startRunAndWaitUntilDispatched(api, document.uri, () =>
            vscode.commands.executeCommand('datascript.runFile', document.uri.toString()),
          );
          const second = vscode.commands.executeCommand('datascript.runFile', document.uri.toString());
          assert.equal(((await first) as RunRecord).outcome, 'cancelled');
          const secondRecord = (await second) as RunRecord;
          assert.equal(secondRecord.outcome, 'ok');
          const summary = await api.waitForPanelRender(
            secondRecord.runId,
            (s) => s.status === 'done',
          );
          assert.equal(summary.decodedRows, 1000);
        });
      });
    });

    describe('terminal output (datascript.run.output = "terminal")', () => {
      before(async () => {
        await vscode.workspace
          .getConfiguration('datascript.run')
          .update('output', 'terminal', vscode.ConfigurationTarget.Workspace);
      });

      after(async () => {
        await vscode.workspace
          .getConfiguration('datascript.run')
          .update('output', undefined, vscode.ConfigurationTarget.Workspace);
      });

      it('shows a Run CodeLens over each query statement', async () => {
        const document = await open('lenses.ds', program);
        await waitForCodes(document.uri, []);
        const lenses = await codeLenses(document.uri);
        assert.deepEqual(
          lenses.map((lens) => [lens.range.start.line, lens.command?.title, lens.command?.arguments]),
          [
            [1, '▶ Run', [document.uri.toString(), 1]],
            [1, '▶ Run file', [document.uri.toString()]],
            [2, '▶ Run', [document.uri.toString(), 2]],
          ],
        );
      });

      it('runs a statement from its CodeLens, with the lets it needs', async () => {
        const document = await open('statement.ds', program);
        const [, , second] = await codeLenses(document.uri);
        const command = second.command!;
        const record = (await vscode.commands.executeCommand(
          command.command,
          ...(command.arguments ?? []),
        )) as RunRecord;
        assert.equal(record.outcome, 'ok');
        assert.equal(record.output, 'order_id\nlong\n--------\n       2\n');
        assert.match(record.terminalText, /^\x1b\[1m▶ statement\.ds \(statement 2\)/);
        assert.match(record.terminalText, /Done in \d+\.\d\d s\./);
        assert.deepEqual(api.lastRun(), record);
      });

      it('runs the whole file, and the statement at the cursor', async () => {
        const document = await open('file.ds', program);
        const record = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(record.outcome, 'ok');
        assert.match(record.output, /^== query 1 \(line 2\) ==\n/);
        assert.match(record.output, /== query 2 \(line 3\) ==\n/);

        const editor = await vscode.window.showTextDocument(document);
        editor.selection = new vscode.Selection(1, 5, 1, 5);
        const atCursor = (await vscode.commands.executeCommand(
          'datascript.runStatement',
        )) as RunRecord;
        assert.equal(atCursor.statement, 1);
        assert.equal(atCursor.output, 'count\nlong\n-----\n    2\n');

        // Two query statements sharing a single line: cursor inside the second statement runs it.
        const inline = await open(
          'inline-two.ds',
          "from 'orders.csv' | count; from 'orders.csv' | project order_id | sort by order_id asc | take 1\n",
        );
        await waitForCodes(inline.uri, []);
        const inlineEditor = await vscode.window.showTextDocument(inline);
        inlineEditor.selection = new vscode.Selection(0, 40, 0, 40);
        const secondInline = (await vscode.commands.executeCommand(
          'datascript.runStatement',
        )) as RunRecord;
        assert.equal(secondInline.outcome, 'ok');
        assert.equal(secondInline.statement, 2);
        assert.equal(secondInline.output, 'order_id\nlong\n--------\n       1\n');
      });

      it('runs nothing on a let or blank line, and runs a multi-line query from line 2 or later', async () => {
        const multiline =
          "let big = from 'orders.csv' | where amount > 15;\n" +
          '\n' +
          "from 'orders.csv' | count;\n" +
          '\n' +
          'from big\n' +
          '| project order_id\n' +
          '| sort by order_id asc\n';
        const document = await open('cursor.ds', multiline);
        await waitForCodes(document.uri, []);
        const editor = await vscode.window.showTextDocument(document);
        const previous = api.lastRun();
        const expectedInfo =
          'Put the cursor in a query statement to run it. `let` statements run with the queries that use them.';

        await captureMessages('showInformationMessage', async (infos) => {
          // Cursor on a `let` statement runs nothing and shows the info message.
          editor.selection = new vscode.Selection(0, 4, 0, 4);
          assert.equal(await vscode.commands.executeCommand('datascript.runStatement'), undefined);
          assert.equal(api.lastRun(), previous);

          // Cursor on a blank line (after `let` or between queries) runs nothing and shows the info message.
          editor.selection = new vscode.Selection(1, 0, 1, 0);
          assert.equal(await vscode.commands.executeCommand('datascript.runStatement'), undefined);
          assert.equal(api.lastRun(), previous);

          editor.selection = new vscode.Selection(3, 0, 3, 0);
          assert.equal(await vscode.commands.executeCommand('datascript.runStatement'), undefined);
          assert.equal(api.lastRun(), previous);

          assert.deepEqual(
            infos.map((m) => m.message),
            [expectedInfo, expectedInfo, expectedInfo],
          );

          // Cursor on line 2 of the multi-line query runs that query with no info message.
          infos.length = 0;
          editor.selection = new vscode.Selection(5, 5, 5, 5);
          const line2 = (await vscode.commands.executeCommand(
            'datascript.runStatement',
          )) as RunRecord;
          assert.equal(line2.outcome, 'ok');
          assert.equal(line2.statement, 2);
          assert.equal(line2.output, 'order_id\nlong\n--------\n       2\n');
          assert.deepEqual(infos, []);

          // Cursor on line 3 of the multi-line query runs the same query.
          editor.selection = new vscode.Selection(6, 5, 6, 5);
          const line3 = (await vscode.commands.executeCommand(
            'datascript.runStatement',
          )) as RunRecord;
          assert.equal(line3.outcome, 'ok');
          assert.equal(line3.statement, 2);
          assert.equal(line3.output, 'order_id\nlong\n--------\n       2\n');
          assert.deepEqual(infos, []);
        });
      });

      it('cuts terminal output according to datascript.run.maxRows', async () => {
        write('many.csv', 'n\n1\n2\n3\n4\n5\n');
        const document = await open('max-rows.ds', "from 'many.csv' | sort by n asc\n");
        await waitForCodes(document.uri, []);
        const config = vscode.workspace.getConfiguration('datascript.run');
        await config.update('maxRows', 2, vscode.ConfigurationTarget.Workspace);
        try {
          const record = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
          assert.equal(record.outcome, 'ok');
          assert.equal(
            record.output,
            'n\nlong\n----\n   1\n   2\n… 3 more rows (show them with --max-rows 5)\n',
          );
          assert.match(record.terminalText, /… 3 more rows \(show them with --max-rows 5\)/);
        } finally {
          await config.update('maxRows', undefined, vscode.ConfigurationTarget.Workspace);
        }
        const full = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(full.outcome, 'ok');
        assert.doesNotMatch(full.output, /more rows/);
        assert.match(full.output, /   5\n$/);
      });

      it('shows a compile error (DS1001) and chart info (DS5001) in the terminal', async () => {
        const bad = await open('compile-error.ds', "from 'orders.csv' | project amout\n");
        await waitForCodes(bad.uri, ['DS1001']);
        const failed = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(failed.outcome, 'failed');
        assert.match(failed.output, /error\[DS1001\]/);
        assert.match(failed.terminalText, /error\[DS1001\]/);
        assert.match(failed.terminalText, /Failed after \d+\.\d\d s\./);

        const chart = await open(
          'chart.ds',
          "from 'orders.csv' | project customer_id, amount | sort by customer_id asc | render barchart\n",
        );
        await waitForCodes(chart.uri, []);
        const rendered = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(rendered.outcome, 'ok');
        assert.match(rendered.output, /info\[DS5001\]/);
        assert.match(rendered.terminalText, /info\[DS5001\]/);
        assert.match(rendered.output, /c-1\s+\|\s+10\.5/);
        assert.match(rendered.terminalText, /Done in \d+\.\d\d s\./);
      });

      it('runs unsaved edits', async () => {
        const document = await open('unsaved.ds', "from 'orders.csv' | count\n");
        const editor = await vscode.window.showTextDocument(document);
        await editor.edit((edit) =>
          edit.replace(new vscode.Range(0, 20, 0, 25), 'summarize total = sum(amount)'),
        );
        assert.equal(document.isDirty, true);
        const record = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(record.output, 'total\nreal\n-----\n 30.5\n');
      });

      it('shows a runtime error in the terminal and as a diagnostic', async () => {
        write('big.csv', 'x\n1\n10000\n');
        const document = await open(
          'overflow.ds',
          "from 'big.csv' | extend y = x * 1000000000000000\n",
        );
        await waitForCodes(document.uri, []);
        const record = (await vscode.commands.executeCommand('datascript.runFile')) as RunRecord;
        assert.equal(record.outcome, 'failed');
        assert.match(record.output, /error\[DS4003\]/);
        assert.match(record.terminalText, /Failed after/);
        await waitForCodes(document.uri, ['DS4003']);

        // The next check after an edit clears it.
        const editor = await vscode.window.showTextDocument(document);
        await editor.edit((edit) => edit.replace(new vscode.Range(0, 32, 0, 48), '2'));
        await waitForCodes(document.uri, []);
      });

      describe('cancellation', () => {
        // A query slow enough to cancel: a few million rows, read in full.
        const slow = "from 'huge.csv' | summarize n = count() by k = x % 1000 | sort by k\n";

        before(() => {
          const rows = Array.from({ length: 3_000_000 }, (_, i) => i).join('\n');
          write('huge.csv', `x\n${rows}\n`);
        });

        it('stops a run when the user presses Ctrl+C in the terminal', async () => {
          const document = await open('cancel.ds', slow);
          const { run: running } = await startRunAndWaitUntilDispatched(api, document.uri, () =>
            vscode.commands.executeCommand('datascript.runFile', document.uri.toString()),
          );
          const terminal = await terminalNamed('DataScript');
          await terminal.processId;
          terminal.sendText('\x03', false);
          const record = (await running) as RunRecord;
          assert.equal(record.outcome, 'cancelled', record.terminalText);
          assert.match(record.terminalText, /Cancelled after/);
        });

        it('cancels a terminal run via datascript.cancelRun', async () => {
          const document = await open('cancel-cmd.ds', slow);
          const { run: running } = await startRunAndWaitUntilDispatched(api, document.uri, () =>
            vscode.commands.executeCommand('datascript.runFile', document.uri.toString()),
          );
          await terminalNamed('DataScript');
          await vscode.commands.executeCommand('datascript.cancelRun');
          const record = (await running) as RunRecord;
          assert.equal(record.outcome, 'cancelled', record.terminalText);
          assert.match(record.terminalText, /Cancelled after/);
        });

        it('cancels the previous run of a document when it runs again', async () => {
          const document = await open('again.ds', slow);
          const { run: first } = await startRunAndWaitUntilDispatched(api, document.uri, () =>
            vscode.commands.executeCommand('datascript.runFile', document.uri.toString()),
          );
          const second = vscode.commands.executeCommand('datascript.runFile', document.uri.toString());
          const firstRecord = (await first) as RunRecord;
          assert.equal(firstRecord.outcome, 'cancelled', firstRecord.terminalText);
          assert.equal(((await second) as RunRecord).outcome, 'ok');
        });

        it('cancels a run when the user closes the DataScript terminal', async () => {
          const document = await open('close-terminal.ds', slow);
          const { run: running } = await startRunAndWaitUntilDispatched(api, document.uri, () =>
            vscode.commands.executeCommand('datascript.runFile', document.uri.toString()),
          );
          const terminal = await terminalNamed('DataScript');
          await focusTerminal(terminal);
          const closed = waitForTerminalClosed(terminal);
          await vscode.commands.executeCommand('workbench.action.terminal.kill');
          const record = (await running) as RunRecord;
          assert.equal(record.outcome, 'cancelled', record.terminalText);
          assert.match(record.terminalText, /Cancelled after/);
          await closed;

          // A later run opens a fresh DataScript terminal and succeeds.
          const followUp = await open('after-close.ds', "from 'orders.csv' | count\n");
          const ok = (await vscode.commands.executeCommand(
            'datascript.runFile',
            followUp.uri.toString(),
          )) as RunRecord;
          assert.equal(ok.outcome, 'ok');
          const reopened = await terminalNamed('DataScript');
          assert.notEqual(reopened, terminal);
        });
      });
    });
  });
});
