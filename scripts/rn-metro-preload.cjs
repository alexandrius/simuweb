// Preloaded into `react-native start`: RN 0.89's CLI calls Metro.runServer
// without watch:true, so Metro 0.88 crawls once and never rebuilds on edits.
// Patch the resolved workspace Metro instance to always enable watching.
if (process.env.SIMUWEB_RN_PROJECT) {
  try {
    const file = require.resolve('metro', { paths: [process.env.SIMUWEB_RN_PROJECT] })
    const Metro = require(file)
    if (typeof Metro.runServer === 'function' && !Metro.__simuwebWatch) {
      const orig = Metro.runServer
      Metro.runServer = function (config, opts) {
        return orig(config, Object.assign({}, opts || {}, { watch: true }))
      }
      Metro.__simuwebWatch = true
    }
  } catch (e) {
    console.error('rn-metro-preload: ' + (e?.message || e))
  }
}
