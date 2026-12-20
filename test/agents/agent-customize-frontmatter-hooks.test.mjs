import assert from "node:assert/strict";
import { test } from "vitest";
import { parse as parseYaml } from "yaml";

import { inspectFrontmatterHooks, parseFrontmatterHooks } from "../../scripts/agent-customize/core/items.mjs";

function frontmatter(body, newline = "\n") {
  return ["---", ...body.split("\n"), "---", "# Skill body", ""].join(newline);
}

// The dependency-free reader returns null-prototype mappings; compare values.
function plain(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

// The yaml package is the reference for the frontmatter body itself.
function assertMatchesYaml(body, newline = "\n") {
  assert.deepStrictEqual(
    plain(parseFrontmatterHooks(frontmatter(body, newline))),
    plain(parseYaml(body.split("\n").join(newline)).hooks),
  );
}

const supported = [
  [
    "the documented matcher and hook list",
    `
name: deploy
description: Deploy the project.
hooks:
  PreToolUse:
    - matcher: Bash
      hooks:
        - type: command
          command: "\\"\${CLAUDE_PROJECT_DIR}/scripts/guard.sh\\" --token fixture-secret"
          timeout: 10
  Stop:
    - hooks:
        - type: command
          command: node hooks/stop.mjs
          async: true
`,
  ],
  [
    "comments, blank lines, and sibling keys in other YAML styles",
    `
name: release
description: >-
  A long description
  across several lines.
tools: [Read, Grep]
# hooks below
hooks:   # trailing comment
  # comment line

  SessionStart:
    - matcher: startup   # inline comment
      hooks:
        - type: command
          command: "echo '#tag' \\"quoted\\" $HOME"   # after the quoted scalar
          statusMessage: Starting up
model: inherit
argument-hint: "[issue]"
`,
  ],
  [
    "a single event mapping and dash-only items",
    `
hooks:
  Stop:
    hooks:
      -
        type: command
        command: stop
`,
  ],
  [
    "single quotes, doubled apostrophes, and scalar types",
    `
hooks:
  PreToolUse:
    - matcher: 'Bash'
      hooks:
        - type: command
          command: 'it''s $HOME && echo "x"'
          timeout: 0
          once: true
          async: false
        - type: prompt
          prompt: Say hi.
          if: 'Bash'
          timeout: 1.5
`,
  ],
  [
    "wide indentation that differs per level",
    `
hooks:
    PreToolUse:
        -   matcher: Bash
            hooks:
                - type: command
                  command: a
`,
  ],
  [
    "colons, hashes without leading space, and empty strings",
    `
hooks:
  Notification:
    - matcher: ""
      hooks:
        - type: command
          command: http://example.test/a#b
`,
  ],
  [
    "a sequence at its key's indentation",
    `
hooks:
  PreToolUse:
  - matcher: Bash
    hooks:
      - type: command
        command: node a.mjs
  Stop:
  - hooks:
      - type: command
        command: node b.mjs
model: inherit
`,
  ],
  [
    "hexadecimal numbers and explicit nulls",
    `
hooks:
  Stop:
    - matcher: ~
      hooks:
        - type: command
          command: node a.mjs
          timeout: 0x1F
`,
  ],
  [
    "several entries and hooks per event",
    `
hooks:
  PostToolUse:
    - matcher: Write|Edit
      hooks:
        - type: command
          command: node a.mjs
        - type: command
          command: node b.mjs
          async: true
    - hooks:
        - type: http
          url: https://example.test/hook
  PreCompact:
    - matcher: manual
      hooks:
        - type: prompt
          prompt: "Summarise: done"
`,
  ],
];

for (const [name, body] of supported) {
  test(`frontmatter hooks reader matches the yaml package: ${name}`, () => {
    assertMatchesYaml(body);
  });
}

test("frontmatter hooks reader matches the yaml package on CRLF input with a byte order mark", () => {
  assertMatchesYaml(supported[0][1], "\r\n");
  assert.deepStrictEqual(
    plain(parseFrontmatterHooks(`\uFEFF${frontmatter(supported[0][1], "\r\n")}`)),
    plain(parseFrontmatterHooks(frontmatter(supported[0][1]))),
  );
});

// Files that declare no hooks at all. The reader must not cry wolf on these.
const declaresNothing = [
  ["no frontmatter", "# Skill body\n"],
  ["frontmatter without hooks", "name: plain\ndescription: No hooks here.\n"],
  ["an empty hooks block", "hooks:\n"],
  ["a null hooks block", "hooks: null\n"],
];

for (const [name, body] of declaresNothing) {
  test(`frontmatter hooks inspection reports nothing declared for ${name}`, () => {
    assert.equal(parseFrontmatterHooks(frontmatter(body)), undefined);
    assert.deepEqual(inspectFrontmatterHooks(frontmatter(body)), { status: "none", hooks: undefined, reason: undefined });
  });
}

// Files that do declare hooks, in a form the reader cannot read. Each is
// reported with the construct the reader stopped on.
const declaresUnreadable = [
  ["a scalar hooks block", "hooks: true\n", "not-a-mapping"],
  ["two hooks keys", "hooks:\n  Stop: []\nhooks:\n  Stop: []\n", "duplicate-key"],
  ["a quoted hooks key", '"hooks":\n  Stop: []\n', "quoted-key"],
  ["a flow mapping", "hooks: {Stop: [{hooks: [{type: command, command: x}]}]}\n", "flow-collection"],
  ["a flow sequence", "hooks:\n  Stop: [{hooks: [{type: command, command: x}]}]\n", "flow-collection"],
  ["a flow mapping inside a sequence", "hooks:\n  Stop:\n    - {hooks: [{type: command, command: x}]}\n", "flow-collection"],
  [
    "an explicit null followed by a deeper line",
    `
hooks:
  Stop:
    - hooks: null
        - type: command
          command: x
`,
    "indentation",
  ],
  ["a scalar that opens a mapping", "hooks:\n  Stop:\n    - hooks:\n        - type: command\n          command: run: now\n", "mapping-indicator"],
  ["a value indicator", "hooks:\n  Stop:\n    - : y\n", "sequence-or-key-indicator"],
  [
    "a block scalar command",
    `
hooks:
  Stop:
    - hooks:
        - type: command
          command: |
            line one
            line two
`,
    "block-scalar",
  ],
  [
    "an unterminated flow collection",
    `
hooks:
  PreToolUse: [unclosed
`,
    "flow-collection",
  ],
  [
    "an unterminated quoted scalar",
    `
hooks:
  Stop:
    - hooks:
        - type: command
          command: "unterminated
`,
    "unterminated-quote",
  ],
  [
    "text after a quoted scalar",
    `
hooks:
  Stop:
    - hooks:
        - type: command
          command: "stop" trailing
`,
    "text-after-quoted-scalar",
  ],
  [
    "a duplicate key",
    `
hooks:
  Stop:
  Stop:
    - hooks:
        - type: command
          command: x
`,
    "duplicate-key",
  ],
  [
    "an anchor",
    `
hooks:
  Stop: &shared
    - hooks:
        - type: command
          command: x
`,
    "anchor-tag-or-indicator",
  ],
  [
    "a nested sequence",
    `
hooks:
  Stop:
    - - hooks:
        - type: command
          command: x
`,
    "sequence-or-key-indicator",
  ],
  [
    "a misaligned mapping continuation",
    `
hooks:
  Stop:
    -   hooks:
          - type: command
            command: x
      matcher: Bash
`,
    "indentation",
  ],
  [
    "a multi-line plain scalar",
    `
hooks:
  Stop:
    - hooks:
        - type: command
          command: node
            hooks/x.mjs
`,
    "indentation",
  ],
];

for (const [name, body, reason] of declaresUnreadable) {
  test(`frontmatter hooks inspection reports ${name} as unreadable`, () => {
    const text = frontmatter(body);
    assert.equal(parseFrontmatterHooks(text), undefined);
    const inspected = inspectFrontmatterHooks(text);
    assert.equal(inspected.status, "unreadable");
    assert.equal(inspected.hooks, undefined);
    assert.equal(inspected.reason, reason);
  });
}

test("frontmatter hooks inspection returns the same mapping the reader returns", () => {
  const text = frontmatter(supported[0][1]);
  const inspected = inspectFrontmatterHooks(text);
  assert.equal(inspected.status, "readable");
  assert.equal(inspected.reason, undefined);
  assert.deepStrictEqual(plain(inspected.hooks), plain(parseFrontmatterHooks(text)));
});
