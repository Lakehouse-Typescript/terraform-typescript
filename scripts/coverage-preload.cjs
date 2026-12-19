const inspector = require('node:inspector');
const { writeFileSync } = require('node:fs');
const { join, sep } = require('node:path');
const { pathToFileURL } = require('node:url');

const root = process.env.TF_TS_COVERAGE_ROOT;
const directory = process.env.TF_TS_COVERAGE_DIR;
if (root && directory) {
  const prefix = pathToFileURL(join(root, 'dist') + sep).href;
  const session = new inspector.Session();
  try { session.connect(); } catch { return; }
  session.post('Profiler.enable');
  session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  process.on('exit', () => {
    session.post('Profiler.takePreciseCoverage', (error, data) => {
      if (error) return;
      const result = data.result.filter(({ url }) => url.startsWith(prefix));
      if (result.length) writeFileSync(join(directory, `coverage-${process.pid}-${Date.now()}.json`), JSON.stringify({ result }));
    });
  });
}
