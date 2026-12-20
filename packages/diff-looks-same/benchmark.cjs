'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const { join, resolve } = require('node:path');
const { performance } = require('node:perf_hooks');

const warmups = 5;
const samples = 24;

function callbackAdapter(compare, defaults = {}) {
  const adapter = (reference, current, options, done) => {
    compare(reference, current, { ...defaults, ...options }).then(
      (result) => done(null, result.equal),
      done
    );
  };
  adapter.createDiff = (options, done) => {
    compare
      .createDiff({ ...defaults, ...options })
      .then(() => done(null), done);
  };
  return adapter;
}

async function main() {
  const [differPath, candidatePath, reference, current] = process.argv.slice(2);
  assert(
    current,
    'Usage: node benchmark.cjs DIFFER_MODULE CANDIDATE REFERENCE.png CURRENT.png'
  );
  const differ = resolve(differPath);
  const candidateEntry = require.resolve(resolve(candidatePath));
  const requireSibling = createRequire(candidateEntry);
  const proxyquire = requireSibling('proxyquire').noCallThru();
  const { PNG } = requireSibling('pngjs');
  const candidate = require(candidateEntry);
  const baseline = require(differ);
  const implementations = [
    callbackAdapter(candidate),
    callbackAdapter(candidate, { ignoreCaret: false }),
  ].map((adapter) => proxyquire(differ, { 'looks-same': adapter }));
  const dir = await mkdtemp(join(os.tmpdir(), 'loki-differ-bench-'));
  try {
    const rows = [];
    for (const [scenario, image, config, tolerance, compatibility = false] of [
      ['identical PNG', reference, {}, 0],
      ['changed PNG, Loki defaults', current, {}, 0],
      ['changed PNG, preserve caret handling', current, {}, 0, true],
      [
        'changed PNG, custom tolerance',
        current,
        { ignoreCaret: false, antialiasingTolerance: 6 },
        2.3,
      ],
    ]) {
      const files = [join(dir, 'baseline.png'), join(dir, 'candidate.png')];
      const differers = [
        baseline(config),
        implementations[Number(compatibility)](config),
      ];
      const compare = (index) =>
        differers[index](reference, image, files[index], tolerance);
      const results = await Promise.all([compare(0), compare(1)]);
      let pixels = '-';
      let sameBytes = '-';
      if (results.every((equal) => equal === false)) {
        const [expected, actual] = await Promise.all(
          files.map((file) => readFile(file))
        );
        sameBytes = expected.equals(actual);
        const a = PNG.sync.read(expected);
        const b = PNG.sync.read(actual);
        assert.deepEqual([a.width, a.height], [b.width, b.height]);
        pixels = 0;
        for (let offset = 0; offset < a.data.length; offset += 4) {
          if (a.data.readUInt32LE(offset) !== b.data.readUInt32LE(offset))
            pixels++;
        }
      }
      const times = [[], []];
      for (let i = 0; i < samples + warmups; i++) {
        for (const index of i % 2 ? [1, 0] : [0, 1]) {
          const start = performance.now();
          await compare(index);
          if (i >= warmups) times[index].push(performance.now() - start);
        }
      }
      const [before, after] = times.map((values) => {
        values.sort((a, b) => a - b);
        return (values[samples / 2 - 1] + values[samples / 2]) / 2;
      });
      rows.push({
        scenario,
        'looks-same p50 ms': before.toFixed(3),
        'candidate p50 ms': after.toFixed(3),
        speedup: `${(before / after).toFixed(2)}x`,
        'same boolean': results[0] === results[1],
        'same PNG bytes': sameBytes,
        'different RGBA pixels': pixels,
      });
    }
    console.log(
      `${process.platform} ${process.arch}, ${os.cpus()[0].model}, Node ${
        process.version
      }; ${warmups} warmups, ${samples} samples`
    );
    console.table(rows);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
