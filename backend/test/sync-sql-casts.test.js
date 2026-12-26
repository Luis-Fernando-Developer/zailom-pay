// Regressão 42P18: sync/webhook KYC não podem ter parâmetro sem uso
// nem parâmetro ambíguo (text + enum) sem cast explícito.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (name) => readFile(new URL(`../src/${name}`, import.meta.url), "utf8");

test("sync KYC: casts explícitos e nenhum parâmetro órfão", async () => {
  const src = await read("recipients-balance.js");
  const fn = src.slice(src.indexOf("syncRecipientFromProvider"), src.indexOf("internalBalance"));
  assert.match(fn, /onboarding_status = coalesce\(\$2::text/);
  assert.match(fn, /kyc_status = coalesce\(\$2::public\.zp_kyc_status/);
  assert.match(fn, /case when \$7::boolean/);
  assert.doesNotMatch(fn, /\[participantId, providerStatus/);
});

test("webhook KYC: mesmo padrão com casts", async () => {
  const src = await read("z2pay-webhooks.js");
  assert.match(src, /onboarding_status = coalesce\(\$3::text/);
  assert.match(src, /case when \$5::boolean/);
  assert.doesNotMatch(src, /when \$3 is not null/);
});
