import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("script embutido do painel compila (login nao recarrega a pagina)", async () => {
  const source = await readFile(new URL("../src/index.js", import.meta.url), "utf8");
  const start = source.indexOf("const panelHtml = `") + "const panelHtml = `".length;
  const end = source.indexOf("`;", start);
  assert.ok(start > 0 && end > start, "panelHtml nao encontrado");
  const html = source.slice(start, end);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(scripts.length > 0, "nenhum script no painel");
  for (const script of scripts) {
    // Compila sem executar: pega erro de sintaxe que mataria o login inteiro.
    assert.doesNotThrow(() => new Function(script));
  }
  assert.match(html, /id="loginForm"/);
  assert.match(html, /addEventListener\("submit"/);
});
