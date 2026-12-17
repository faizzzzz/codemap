// A small TypeScript project with git history, for the integration test and for trying the extension
// by hand: a shop with an interface, classes, module functions and calls across files, committed, then
// changed without committing (one method modified, one removed, one added).

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const BASE: Record<string, string> = {
  'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'commonjs', strict: true }, include: ['src'] }, null, 2),
  'src/pricing/discount.ts': `export interface Discount {
  apply(amount: number): number;
}

export class TenPercent implements Discount {
  apply(amount: number): number {
    return amount * 0.9;
  }
}
`,
  'src/pricing/calculator.ts': `import { Discount } from './discount';

export function roundPrice(value: number): number {
  return Math.round(value * 100) / 100;
}

export class Calculator {
  constructor(private readonly discount: Discount) {}

  total(base: number): number {
    return roundPrice(this.discount.apply(base));
  }

  oldTotal(base: number): number {
    return base;
  }
}
`,
  'src/orders/orders.ts': `import { Calculator } from '../pricing/calculator';
import { TenPercent } from '../pricing/discount';

export class Orders {
  private readonly calc = new Calculator(new TenPercent());

  place(base: number): number {
    return this.calc.total(base);
  }
}
`,
  'src/main.ts': `import { Orders } from './orders/orders';

function main(): void {
  console.log(new Orders().place(10));
}

main();
`,
};

/** The uncommitted changes: total() modified, oldTotal() removed, cancel() added. */
const CHANGES: Record<string, (text: string) => string> = {
  'src/pricing/calculator.ts': (t) => t
    .replace('return roundPrice(this.discount.apply(base));', 'const discounted = this.discount.apply(base);\n    return roundPrice(Math.max(discounted, 0));')
    .replace(/\n\n  oldTotal\(base: number\): number \{\n    return base;\n  \}/, ''),
  'src/orders/orders.ts': (t) => t.replace(/\n\}\n$/, '\n\n  cancel(orderId: number): void {\n    console.log(\'cancel\', orderId);\n  }\n}\n'),
};

function git(dir: string, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=CodeMap test', '-c', 'user.email=test@example.invalid', ...args], { cwd: dir, stdio: 'pipe' });
}

/** Writes the demo into [dir] (emptied first), commits it, and applies the uncommitted changes. */
export function createDemo(dir: string): string {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [file, text] of Object.entries(BASE)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  git(dir, 'init', '-q');
  git(dir, 'checkout', '-q', '-b', 'main'); // not `init -b`: older git versions lack it
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'Shop');
  for (const [file, change] of Object.entries(CHANGES)) {
    const full = path.join(dir, file);
    const before = fs.readFileSync(full, 'utf8');
    const after = change(before);
    if (after === before) throw new Error(`demo change did not apply to ${file}`);
    fs.writeFileSync(full, after);
  }
  return dir;
}

// `node out/vscode/src/test/fixture.js <dir>` creates the demo for trying the extension by hand.
if (require.main === module) {
  const dir = path.resolve(process.argv[2] ?? 'codemap-demo');
  createDemo(dir);
  console.log(`Created the demo in ${dir}`);
}
