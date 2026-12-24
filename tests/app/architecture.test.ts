import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { projectRoot } from "../../src/paths.ts";

const root = join(projectRoot, "src");
const files = readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter(path => path.endsWith(".ts")).map(path => path.replaceAll("\\", "/"));

// 只把运行时会加载的本地模块放入依赖图。类型引用不会触发模块初始化。
function dependencies(file: string) {
  const ast = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest);
  const edges = new Set<string>();
  function include(node: ts.Expression | undefined) {
    if (node && ts.isStringLiteral(node) && node.text.startsWith(".")) {
      edges.add(posix.join(posix.dirname(file), node.text));
    }
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      if (clause?.isTypeOnly || (!clause?.name && named && ts.isNamedImports(named) &&
          named.elements.length && named.elements.every(e => e.isTypeOnly))) return;
      include(node.moduleSpecifier);
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      include(node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      include(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return edges;
}

const graph = new Map(files.map(file => [file, dependencies(file)]));

test("源码运行时依赖无环，失败时显示完整的循环路径", () => {
  const done = new Set<string>();
  const stack: string[] = [];
  function visit(file: string) {
    if (done.has(file)) return;
    const index = stack.indexOf(file);
    if (index >= 0) assert.fail([...stack.slice(index), file].join(" → "));
    const deps = graph.get(file);
    assert.ok(deps, "源码引用了 src 之外或不存在的文件 " + file);
    stack.push(file);
    for (const dep of deps) visit(dep);
    stack.pop();
    done.add(file);
  }
  for (const file of files) visit(file);
});

test("业务模块不依赖界面，学习算法不加载飞书实现，模型层独立于应用", () => {
  for (const [from, deps] of graph) for (const to of deps) {
    const layer = from.split("/")[0];
    const target = to.split("/")[0];
    const edge = from + " → " + to;
    if (target === "cli" || target === "desktop") assert.equal(layer, target, edge);
    if (target === "app") assert.ok(["desktop", "cli", "app"].includes(layer), edge);
    if (layer === "models") assert.equal(target, "models", edge);
    if (["learning", "memory", "storage", "context", "tasks", "automation"].includes(layer)
      && from !== "learning/scheduled.ts") {
      assert.ok(!["integrations", "agent", "tools"].includes(target), edge);
    }
    if (from === "desktop/server.ts") assert.ok(target === "desktop" || to === "paths.ts", edge);
  }
});
