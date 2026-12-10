// jsdom has no `CSS.escape`, which Monaco's theme service calls while it
// initializes. Identifier-safe characters pass through; everything else is
// escaped as a code point, which is all Monaco's class names need.
const css = ((globalThis as { CSS?: { escape?: (value: string) => string } }).CSS ??= {});
css.escape ??= (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, ch => `\\${ch.codePointAt(0)!.toString(16)} `);
