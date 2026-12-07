// Also runs in the two system WebViews; no network or Node APIs are used there.
function verifyRename(prepare) {
  const device = 'aaaaaaaaaaaa';
  const last = '0000000003e8-ffff-bbbbbbbbbbbb';
  const got = prepare('  Квартальный отчёт — WASM  ', device, last, 999);
  if (JSON.stringify(got) !== JSON.stringify(['Квартальный отчёт — WASM', '0000000003e9-0000-aaaaaaaaaaaa'])) {
    throw new Error(`Unexpected rename result: ${JSON.stringify(got)}`);
  }
  if (prepare(' \t ', device, last, 999) !== null || prepare('Title', device, 'invalid', 999) !== null) {
    throw new Error('Accepted invalid input');
  }
}

if (typeof process !== 'undefined' && process.argv?.[2]) {
  await import(`file://${process.argv[2]}/wasm_exec.mjs`);
  const go = new globalThis.Go();
  const { readFile } = await import('node:fs/promises');
  const { instance } = await WebAssembly.instantiate(await readFile(`${process.argv[2]}/probe.wasm`), go.importObject);
  void go.run(instance);
  verifyRename(globalThis.prepareRename);
  console.log('PASS: browser Go/WASM rename preparation');
  process.exit(0);
}
