// Browser-native React Native bundle builder.
//
// The workspace's editable app and its node_modules are read through the
// page's workspaceFs (the same HTTP-backed tree the guest shell edits). Source
// files are transformed in this tab with @babel/standalone and flow-parser
// (both served by the local server as vendored npm assets), resolved with
// Metro-compatible platform/package rules, and emitted as a self-contained
// production bundle evaluated by Hermes in the simulator. There is no host
// Metro process and no guest Node/Metro startup.
//
// Transform results are cached per file: a reload after editing App.tsx only
// re-transforms the changed file and re-emits the cached module graph.

const SRC_EXTS = ['.ios.js', '.ios.jsx', '.ios.ts', '.ios.tsx', '.native.js', '.native.jsx', '.native.ts', '.native.tsx', '.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs', '.json']
const ASSET_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg'])
const WORKSPACE_ROOT = '/'
const ENTRY = '/index.js'
const POLYFILL_CONSOLE = '/node_modules/@react-native/js-polyfills/console.js'
const POLYFILL_ERROR_GUARD = '/node_modules/@react-native/js-polyfills/error-guard.js'

const dirname = (p) => (p === '/' ? '/' : p.slice(0, p.lastIndexOf('/')) || '/')
const basename = (p) => p.slice(p.lastIndexOf('/') + 1)
const extname = (p) => {
  const b = basename(p)
  const i = b.lastIndexOf('.')
  return i > 0 ? b.slice(i).toLowerCase() : ''
}
function normalizePath(p) {
  const parts = []
  for (const part of String(p).split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}
const joinPath = (a, b) => normalizePath(a + '/' + b)

let browserDepsPromise = null
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = src
    s.async = true
    s.onload = () => { s.remove(); resolve() }
    s.onerror = () => { s.remove(); reject(new Error('could not load ' + src)) }
    document.head.appendChild(s)
  })
}

function makeFlowParserLoader(files) {
  const cache = new Map()
  const fakeProcess = { argv: [], exitCode: 0, env: {} }
  const fakeBuffer = {
    from(input, enc) {
      if (enc === 'base64') {
        const bin = atob(String(input))
        const out = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
        return out
      }
      return new TextEncoder().encode(String(input))
    },
  }
  const fakeFs = {
    readFileSync() { throw new Error('fs is unavailable in the browser') },
  }
  const fakePath = {
    dirname(p) { return dirname(p) },
    normalize(p) { return normalizePath(p) },
    join(...parts) { return normalizePath(parts.join('/')) },
  }
  const fakeCrypto = {
    randomFillSync(view) { crypto.getRandomValues(view); return view },
    randomBytes(n) { return crypto.getRandomValues(new Uint8Array(n)) },
  }
  function resolveVirtual(fromFile, spec) {
    if (spec === 'fs') return null
    if (spec === 'path') return null
    if (spec === 'crypto') return null
    if (spec === 'flow-estree') return '/flow-estree/dist/index.js'
    if (!spec.startsWith('.')) throw new Error(`flow-parser: unexpected dependency "${spec}"`)
    const base = joinPath(dirname(fromFile), spec)
    for (const candidate of [base, base + '.js', base + '/index.js']) {
      if (Object.prototype.hasOwnProperty.call(files, candidate)) return candidate
    }
    throw new Error(`flow-parser: missing module "${spec}" from ${fromFile}`)
  }
  function loadVirtual(file) {
    const hit = cache.get(file)
    if (hit) return hit.exports
    if (!Object.prototype.hasOwnProperty.call(files, file)) throw new Error('flow-parser: missing file ' + file)
    const module = { exports: {} }
    cache.set(file, module)
    const localRequire = (spec) => {
      if (spec === 'fs') return fakeFs
      if (spec === 'path') return fakePath
      if (spec === 'crypto') return fakeCrypto
      return loadVirtual(resolveVirtual(file, spec))
    }
    const dir = dirname(file)
    const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', 'process', 'Buffer', files[file] + '\n//# sourceURL=' + file)
    fn(localRequire, module, module.exports, '/' + file, dir, fakeProcess, fakeBuffer)
    return module.exports
  }
  return loadVirtual('/flow-parser/dist/index.js')
}

async function ensureBrowserDeps() {
  if (browserDepsPromise) return browserDepsPromise
  browserDepsPromise = (async () => {
    const flowFilesPromise = fetch('/live/vendor/flow-parser-files', { cache: 'no-store' })
      .then((r) => { if (!r.ok) throw new Error('flow-parser assets: HTTP ' + r.status); return r.json() })
    const babelPromise = globalThis.Babel ? Promise.resolve() : loadScript('/live/vendor/babel.min.js')
    const [flowFiles] = await Promise.all([flowFilesPromise, babelPromise])
    if (!globalThis.Babel) throw new Error('@babel/standalone failed to initialize')
    const FlowParser = makeFlowParserLoader(flowFiles)
    return { Babel: globalThis.Babel, FlowParser }
  })()
  try { return await browserDepsPromise } catch (e) { browserDepsPromise = null; throw e }
}

// The RN babel preset's codegen pass turns codegenNativeComponent<T>(name)
// declarations into static view configs. Implement the subset RN's built-in
// native components need so Fabric gets real view configs in bridgeless mode.
function makeCodegenPlugin(api) {
  const t = api.types || api
  function topName(name) {
    if (name.startsWith('on')) return name.replace(/^on/, 'top')
    if (!name.startsWith('top')) return 'top' + name[0].toUpperCase() + name.slice(1)
    return name
  }
  function propExpr(kind) {
    if (kind === true) return t.booleanLiteral(true)
    const req = (mod) => t.callExpression(t.identifier('require'), [t.stringLiteral(mod)])
    const unstable = () => req('react-native/unstable-internals-do-not-use')
    if (kind === 'color') return t.memberExpression(unstable(), t.identifier('colorAttribute'))
    if (kind === 'colorArray') return t.objectExpression([t.objectProperty(t.identifier('process'), t.memberExpression(unstable(), t.identifier('processColorArray')))])
    if (kind === 'image') return t.objectExpression([t.objectProperty(t.identifier('process'), t.memberExpression(t.memberExpression(req('react-native'), t.identifier('Image')), t.identifier('resolveAssetSource')))])
    return t.booleanLiteral(true)
  }
  function buildConfig(name, info) {
    const validAttrs = info.props.map(([k, kind]) => t.objectProperty(t.identifier(k), propExpr(kind)))
    if (info.events.length) {
      const evAttrs = t.objectExpression(info.events.map((e) => t.objectProperty(t.identifier(e.name), t.booleanLiteral(true))))
      const cond = t.callExpression(
        t.memberExpression(
          t.callExpression(t.identifier('require'), [t.stringLiteral('react-native/unstable-internals-do-not-use')]),
          t.identifier('ConditionallyIgnoredEventHandlers')
        ),
        [evAttrs]
      )
      validAttrs.push(t.spreadElement(cond))
    }
    const props = [t.objectProperty(t.identifier('uiViewClassName'), t.stringLiteral(name))]
    const direct = info.events.filter((e) => !e.bubbling)
    const bubbling = info.events.filter((e) => e.bubbling)
    if (bubbling.length) {
      const evEntries = bubbling.map((e) => t.objectProperty(t.identifier(topName(e.name)), t.objectExpression([
        t.objectProperty(t.identifier('phasedRegistrationNames'), t.objectExpression([
          t.objectProperty(t.identifier('captured'), t.stringLiteral(e.name + 'Capture')),
          t.objectProperty(t.identifier('bubbled'), t.stringLiteral(e.name)),
        ])),
      ])))
      props.push(t.objectProperty(t.identifier('bubblingEventTypes'), t.objectExpression(evEntries)))
    }
    if (direct.length) {
      const evEntries = direct.map((e) => t.objectProperty(t.identifier(topName(e.name)), t.objectExpression([
        t.objectProperty(t.identifier('registrationName'), t.stringLiteral(e.name)),
      ])))
      props.push(t.objectProperty(t.identifier('directEventTypes'), t.objectExpression(evEntries)))
    }
    props.push(t.objectProperty(t.identifier('validAttributes'), t.objectExpression(validAttrs)))
    return t.objectExpression(props)
  }
  function isNullish(tn) {
    while (tn && (tn.type === 'NullableTypeAnnotation' || tn.type === 'TypeAnnotation')) tn = tn.typeAnnotation
    return tn
  }
  function propsFromType(aliasMap, typeName) {
    const props = []
    const events = []
    const seen = new Set()
    function visitType(name) {
      if (!name || seen.has(name)) return
      seen.add(name)
      let obj = aliasMap.get(name)
      if (!obj) return
      if (obj.type === 'GenericTypeAnnotation') {
        const n = obj.id?.name
        if ((n === 'Readonly' || n === '$ReadOnly') && obj.typeParameters?.params?.[0]) obj = obj.typeParameters.params[0]
        else return
      }
      if (!obj || obj.type !== 'ObjectTypeAnnotation') return
      for (const p of obj.properties || []) {
        if (p.type === 'ObjectTypeSpreadProperty') {
          const arg = p.argument
          if (arg && arg.type === 'GenericTypeAnnotation' && arg.id?.name) visitType(arg.id.name)
          continue
        }
        if (p.type !== 'ObjectTypeProperty') continue
        const key = p.key?.name || p.key?.value
        if (!key) continue
        let tn = isNullish(p.value || p.typeAnnotation)
        if (tn && tn.type === 'UnionTypeAnnotation') {
          tn = (tn.types || []).find((x) => x.type !== 'NullLiteralTypeAnnotation' && x.type !== 'VoidTypeAnnotation') || tn.types?.[0]
        }
        if (tn && tn.type === 'GenericTypeAnnotation') {
          let n = tn.id?.name
          if (n === 'WithDefault' || n === 'Readonly' || n === '$ReadOnly') {
            tn = isNullish(tn.typeParameters?.params?.[0])
            n = tn?.type === 'GenericTypeAnnotation' ? tn.id?.name : null
          }
          if (n === 'DirectEventHandler' || n === 'BubblingEventHandler') {
            events.push({ name: key, bubbling: n === 'BubblingEventHandler' })
            props.push([key, true])
            continue
          }
          if (n === 'ColorValue' || n === 'ProcessedColorValue') { props.push([key, 'color']); continue }
          if (n === 'ImageSource' || n === 'ImageSourcePropType') { props.push([key, 'image']); continue }
          if ((n === 'Array' || n === 'ReadonlyArray' || n === '$ReadOnlyArray') && tn.typeParameters?.params?.[0]) {
            const el = isNullish(tn.typeParameters.params[0])
            if (el && el.type === 'GenericTypeAnnotation' && (el.id?.name === 'ColorValue' || el.id?.name === 'ProcessedColorValue')) {
              props.push([key, 'colorArray'])
              continue
            }
          }
        }
        if (tn && tn.type === 'ArrayTypeAnnotation') {
          const el = isNullish(tn.elementType)
          if (el && el.type === 'GenericTypeAnnotation' && (el.id?.name === 'ColorValue' || el.id?.name === 'ProcessedColorValue')) {
            props.push([key, 'colorArray'])
            continue
          }
        }
        props.push([key, true])
      }
    }
    visitType(typeName)
    return { props, events }
  }
  function unwrapExpr(n) {
    while (n && (n.type === 'TSAsExpression' || n.type === 'TypeCastExpression')) n = n.expression
    return n
  }
  function optsString(expr, key) {
    if (!expr || expr.type !== 'ObjectExpression') return null
    for (const p of expr.properties) {
      if (p.type === 'ObjectProperty' && p.key?.name === key && p.value?.type === 'StringLiteral') return p.value.value
    }
    return null
  }
  return {
    name: 'simuweb-codegen-native-component',
    visitor: {
      Program(path) {
        const aliasMap = new Map()
        for (const node of path.node.body) {
          if (node.type === 'TypeAlias' && node.id?.name) aliasMap.set(node.id.name, node.right)
        }
        for (const node of path.node.body) {
          if (node.type !== 'ExportDefaultDeclaration') continue
          const expr = unwrapExpr(node.declaration)
          if (!expr || expr.type !== 'CallExpression') continue
          const callee = expr.callee
          if (!callee || callee.type !== 'Identifier' || callee.name !== 'codegenNativeComponent') continue
          const arg0 = expr.arguments?.[0]
          if (!arg0 || arg0.type !== 'StringLiteral') continue
          let compName = arg0.value
          const opts = expr.arguments?.[1]
          const paper = optsString(opts, 'paperComponentName')
          if (paper) compName = paper
          const typeArg = expr.typeArguments?.params?.[0] || expr.typeParameters?.params?.[0]
          const typeName = typeArg?.type === 'GenericTypeAnnotation' ? typeArg.id?.name : null
          const info = typeName ? propsFromType(aliasMap, typeName) : { props: [], events: [] }
          const config = buildConfig(compName, info)
          const registryGet = t.memberExpression(
            t.callExpression(t.identifier('require'), [t.stringLiteral('react-native/Libraries/NativeComponent/NativeComponentRegistry')]),
            t.identifier('get')
          )
          node.declaration = t.callExpression(registryGet, [t.stringLiteral(compName), t.arrowFunctionExpression([], config)])
        }
      },
    },
  }
}

function makeDevConstPlugin(api) {
  const t = api.types || api
  const boolVal = (n) => (n.type === 'BooleanLiteral' ? n.value : null)
  return {
    name: 'simuweb-dev-const',
    visitor: {
      Identifier(path) {
        if (path.node.name === '__DEV__' && path.isReferencedIdentifier() && !path.scope.hasBinding('__DEV__')) {
          path.replaceWith(t.booleanLiteral(false))
        }
      },
      IfStatement: {
        exit(path) {
          const test = path.node.test
          let value = boolVal(test)
          if (value == null) {
            try {
              const ev = path.get('test').evaluate()
              if (ev.confident) value = !!ev.value
            } catch {}
          }
          if (value == null) return
          const keep = value ? path.node.consequent : path.node.alternate
          if (keep) path.replaceWith(keep)
          else path.remove()
        },
      },
      ConditionalExpression: {
        exit(path) {
          const test = path.node.test
          let value = boolVal(test)
          if (value == null) {
            try {
              const ev = path.get('test').evaluate()
              if (ev.confident) value = !!ev.value
            } catch {}
          }
          if (value == null) return
          path.replaceWith(value ? path.node.consequent : path.node.alternate)
        },
      },
    },
  }
}

function transformSource(Babel, FlowParser, file, src) {
  const ext = extname(file)
  const isTS = ext === '.ts' || ext === '.tsx'
  const plugins = [
    makeDevConstPlugin,
    makeCodegenPlugin,
    'transform-block-scoping',
    'proposal-export-default-from',
    ['transform-react-jsx', { runtime: 'automatic', importSource: 'react' }],
    ['transform-modules-commonjs', { strict: false, strictMode: false, allowTopLevelThis: true }],
  ]
  let res
  if (isTS) {
    res = Babel.transform(src, {
      filename: file,
      babelrc: false,
      configFile: false,
      presets: [['typescript', { isTSX: ext === '.tsx', allExtensions: true, allowDeclareFields: true }]],
      plugins,
      sourceType: 'unambiguous',
      retainLines: false,
      compact: true,
      comments: false,
    })
  } else {
    const ast = FlowParser.parse(src, { babel: true, reactRuntimeTarget: '19', sourceType: 'unambiguous' })
    res = Babel.transformFromAst(ast, src, {
      filename: file,
      babelrc: false,
      configFile: false,
      presets: [['flow', { all: true }]],
      plugins,
      sourceType: 'unambiguous',
      retainLines: false,
      compact: true,
      comments: false,
    })
  }
  const code = res.code
  const specs = []
  const re = /require\(\s*(['"])((?:\\.|(?!\1).)*)\1\s*\)/g
  let m
  while ((m = re.exec(code))) {
    const spec = m[2]
    if (!specs.includes(spec)) specs.push(spec)
  }
  return { code, specs }
}

export function createBrowserPackager({ workspaceFs, log = () => {} }) {
  const transformCache = new Map() // file -> { code, specs, version? }
  const resolveCache = new Map() // fromFile\0spec -> file|null
  const dirCache = new Map() // dir -> Map(name -> type) | null
  let stats = { builds: 0, transforms: 0, cacheHits: 0, lastBuildMs: 0, lastTransformMs: 0, modules: 0 }

  function invalidate(paths) {
    const list = Array.isArray(paths) ? paths : [paths]
    for (const raw of list) {
      if (!raw) continue
      const p = raw === '/' ? '/' : normalizePath(raw)
      dirCache.delete(p)
      const parent = dirname(p)
      dirCache.delete(parent)
    }
    resolveCache.clear()
  }

  async function dirEntries(dir) {
    if (dirCache.has(dir)) return dirCache.get(dir)
    let ents = null
    try {
      const list = await workspaceFs.readdir(dir)
      ents = new Map()
      for (const e of list || []) ents.set(e.name, e.type)
    } catch {
      ents = null
    }
    dirCache.set(dir, ents)
    return ents
  }
  async function isFile(p) {
    const ents = await dirEntries(dirname(p))
    if (!ents) return false
    const type = ents.get(basename(p))
    return type === 'file' || type === 'symlink'
  }
  async function isDir(p) {
    const ents = await dirEntries(dirname(p))
    if (!ents) return false
    return ents.get(basename(p)) === 'dir'
  }
  async function readTextFile(p) {
    const f = await workspaceFs.open(p, {})
    try {
      const a = await f.getattr()
      if (!a || a.type === 'dir') throw new Error('EISDIR: ' + p)
      if (a.size === 0) return ''
      const chunks = []
      let off = 0
      while (off < a.size) {
        const d = await f.read(off, Math.min(1 << 20, a.size - off))
        if (!d || !d.length) break
        chunks.push(d)
        off += d.length
      }
      let out
      if (chunks.length === 1) out = chunks[0]
      else {
        out = new Uint8Array(off)
        let pos = 0
        for (const c of chunks) { out.set(c, pos); pos += c.length }
      }
      return new TextDecoder().decode(out)
    } finally {
      try { await f.close() } catch {}
    }
  }
  async function readPackageJson(dir) {
    const p = joinPath(dir, 'package.json')
    try {
      const text = await readTextFile(p)
      return JSON.parse(text)
    } catch { return null }
  }

  async function resolveFile(base) {
    base = normalizePath(base)
    const m = base.match(/\.(js|jsx|ts|tsx|json|mjs|cjs)$/)
    if (m) {
      const stem = base.slice(0, -m[0].length)
      const ext = m[0]
      for (const plat of ['.ios', '.native']) if (await isFile(stem + plat + ext)) return stem + plat + ext
      if (await isFile(base)) return base
      return null
    }
    if (await isFile(base)) return base
    for (const ext of SRC_EXTS) if (await isFile(base + ext)) return base + ext
    if (await isDir(base)) {
      const pkg = await readPackageJson(base)
      if (pkg) {
        for (const field of ['react-native', 'browser', 'main']) {
          if (typeof pkg[field] === 'string') {
            const r = await resolveFile(joinPath(base, pkg[field]))
            if (r) return r
          }
        }
      }
      for (const ext of SRC_EXTS) {
        const p = joinPath(base, 'index' + ext)
        if (await isFile(p)) return p
      }
    }
    return null
  }

  function pickCondition(value) {
    if (typeof value === 'string') return value
    if (Array.isArray(value)) {
      for (const v of value) { const r = pickCondition(v); if (r) return r }
      return null
    }
    if (value && typeof value === 'object') {
      for (const k of ['react-native', 'browser', 'require', 'default']) {
        if (k in value) { const r = pickCondition(value[k]); if (r) return r }
      }
    }
    return null
  }
  function resolveExportsTarget(exportsField, subpath) {
    const key = subpath === '' ? '.' : './' + subpath
    if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
      return subpath === '' ? pickCondition(exportsField) : null
    }
    if (!exportsField || typeof exportsField !== 'object') return null
    const keys = Object.keys(exportsField)
    const hasSubpathKeys = keys.some((k) => k.startsWith('.'))
    if (!hasSubpathKeys) return subpath === '' ? pickCondition(exportsField) : null
    if (!(key in exportsField)) {
      // Support simple * patterns such as react-native's "./Libraries/*".
      let best = null
      for (const k of keys) {
        if (!k.includes('*')) continue
        const [pre, post] = k.split('*')
        if (!key.startsWith(pre) || !key.endsWith(post) || key.length < pre.length + post.length) continue
        if (!best || pre.length > best.pre.length) best = { pre, post, target: exportsField[k], match: key.slice(pre.length, key.length - post.length) }
      }
      if (!best) return null
      const picked = pickCondition(best.target)
      return typeof picked === 'string' ? picked.replace(/\*/g, best.match) : null
    }
    const picked = pickCondition(exportsField[key])
    if (typeof picked === 'string') return picked
    if (picked && subpath) {
      // Condition object whose target has a wildcard isn't useful here.
      return null
    }
    return picked
  }

  async function resolvePackage(spec, fromDir) {
    let name, sub
    if (spec.startsWith('@')) {
      const parts = spec.split('/')
      name = parts.slice(0, 2).join('/')
      sub = parts.slice(2).join('/')
    } else {
      const parts = spec.split('/')
      name = parts[0]
      sub = parts.slice(1).join('/')
    }
    let dir = fromDir
    for (;;) {
      const nm = joinPath(dir, 'node_modules/' + name)
      if (await isDir(nm)) {
        const pkg = await readPackageJson(nm)
        if (pkg && pkg.exports && (typeof pkg.exports === 'string' || typeof pkg.exports === 'object')) {
          const target = resolveExportsTarget(pkg.exports, sub)
          if (typeof target === 'string') {
            const r = await resolveFile(joinPath(nm, target))
            if (r) return r
          }
        }
        if (sub) {
          const r = await resolveFile(joinPath(nm, sub))
          if (r) return r
        } else {
          for (const field of ['react-native', 'browser', 'main']) {
            if (typeof pkg?.[field] === 'string') {
              const r = await resolveFile(joinPath(nm, pkg[field]))
              if (r) return r
            }
          }
          const r = await resolveFile(joinPath(nm, 'index'))
          if (r) return r
        }
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return null
  }

  async function resolveSpec(spec, fromFile) {
    const key = fromFile + '\0' + spec
    if (resolveCache.has(key)) return resolveCache.get(key)
    let r = null
    if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') {
      r = await resolveFile(joinPath(dirname(fromFile), spec))
    } else if (spec.startsWith('/')) {
      r = await resolveFile(spec)
    } else {
      r = await resolvePackage(spec, dirname(fromFile))
    }
    resolveCache.set(key, r)
    return r
  }

  function assetModule(file) {
    const rel = dirname(file).split('/').filter(Boolean).join('/')
    const parsed = basename(file)
    const dot = parsed.lastIndexOf('.')
    const name = dot > 0 ? parsed.slice(0, dot) : parsed
    const ext = (dot > 0 ? parsed.slice(dot + 1) : 'png').toLowerCase()
    const asset = {
      httpServerLocation: '/' + rel,
      width: 1,
      height: 1,
      scales: [1],
      hash: 'simuweb-' + (rel + '/' + parsed).replace(/[^a-z0-9]/gi, '').slice(0, 16),
      name,
      type: ext,
    }
    const spec = 'react-native/asset-registry'
    return { code: `module.exports = require(${JSON.stringify(spec)}).registerAsset(${JSON.stringify(asset)});`, specs: [spec] }
  }

  async function transformFile(Babel, FlowParser, file) {
    const ext = extname(file)
    if (ASSET_EXTS.has(ext)) return assetModule(file)
    let src
    if (ext === '.json') {
      src = await readTextFile(file)
      try { JSON.parse(src) } catch (e) { throw new Error(`${file}: invalid JSON (${e.message})`) }
      return { code: `module.exports = ${src.trim()};`, specs: [] }
    }
    src = await readTextFile(file)
    try {
      return transformSource(Babel, FlowParser, file, src)
    } catch (e) {
      const msg = String(e?.message || e)
      throw new Error(`${file}: ${msg}`)
    }
  }

  async function build({ changed = null } = {}) {
    const t0 = performance.now()
    const { Babel, FlowParser } = await ensureBrowserDeps()
    if (changed && changed.length) invalidate(changed)
    stats.builds++
    const changedSet = new Set(changed || [])
    const records = new Map() // file -> Promise<record>
    const finalRecords = new Map() // file -> record
    let transforms = 0
    let cacheHits = 0
    let transformMs = 0

    async function ensureRecord(file) {
      if (records.has(file)) return records.get(file)
      const p = (async () => {
        let rec
        const cached = transformCache.get(file)
        if (cached && !changedSet.has(file)) {
          cacheHits++
          rec = cached
        } else {
          const t1 = performance.now()
          const transformed = await transformFile(Babel, FlowParser, file)
          transformMs += performance.now() - t1
          transforms++
          rec = { code: transformed.code, specs: transformed.specs }
          transformCache.set(file, rec)
        }
        const resolved = await Promise.all(rec.specs.map(async (spec) => {
          const target = await resolveSpec(spec, file)
          if (!target) throw new Error(`Cannot resolve "${spec}" from ${file}`)
          return { spec, file: target }
        }))
        const resolvedMap = Object.create(null)
        for (const d of resolved) resolvedMap[d.spec] = d.file
        const out = { file, code: rec.code, specs: rec.specs, deps: resolved, resolvedMap }
        finalRecords.set(file, out)
        return out
      })()
      records.set(file, p)
      return p
    }

    const visited = new Set()
    async function walk(file) {
      if (visited.has(file)) return
      visited.add(file)
      const rec = await ensureRecord(file)
      await Promise.all(rec.deps.map((d) => walk(d.file)))
    }

    let setupEnv
    try {
      setupEnv = await resolveSpec('react-native/setup-env', ENTRY)
    } catch {}
    if (!setupEnv) throw new Error('Cannot resolve react-native/setup-env in /node_modules')
    if (!(await isFile(ENTRY))) throw new Error('Workspace entry /index.js not found')
    if (!(await isFile(POLYFILL_CONSOLE))) throw new Error('Workspace node_modules missing @react-native/js-polyfills/console.js')
    if (!(await isFile(POLYFILL_ERROR_GUARD))) throw new Error('Workspace node_modules missing @react-native/js-polyfills/error-guard.js')
    const roots = [POLYFILL_CONSOLE, POLYFILL_ERROR_GUARD, setupEnv, ENTRY]
    for (const r of roots) await walk(r)
    await Promise.all([...records.values()])

    // Deterministic module order: roots first, then dependency DFS.
    const ordered = []
    const idByFile = new Map()
    const seen = new Set()
    function order(file) {
      if (seen.has(file)) return
      seen.add(file)
      const rec = finalRecords.get(file)
      if (!rec) return
      idByFile.set(file, ordered.length)
      ordered.push(rec)
      for (const d of rec.deps) order(d.file)
    }
    for (const r of roots) order(r)

    const out = []
    out.push(`var __BUNDLE_START_TIME__=globalThis.nativePerformanceNow?nativePerformanceNow():Date.now(),__DEV__=false,process=globalThis.process||{},__METRO_GLOBAL_PREFIX__='';process.env=process.env||{};process.env.NODE_ENV=process.env.NODE_ENV||"production";\n`)
    out.push(`(function(global){\n'use strict';\nvar modules = new Map();\nfunction __d(factory, id, depMap){ modules.set(id,{factory,depMap,module:{exports:{}},initialized:false}); }\nfunction __r(id){ var m=modules.get(id); if(!m) throw new Error('module '+id+' not found'); if(m.initialized) return m.module.exports; m.initialized=true; function req(spec){ var dep=m.depMap[spec]; if(dep===undefined) throw new Error('dep '+spec+' not found in '+id); return __r(dep); } m.factory(global, req, m.module, m.module.exports); return m.module.exports; }\nglobal.__d=__d;global.__r=__r;global.__c=function(){};\n`)
    for (const rec of ordered) {
      const id = idByFile.get(rec.file)
      const depIds = {}
      for (const d of rec.deps) depIds[d.spec] = idByFile.get(d.file)
      out.push(`__d(function(global, require, module, exports){\n${rec.code}\n},${id},${JSON.stringify(depIds)});\n`)
    }
    out.push(`__r(${idByFile.get(POLYFILL_CONSOLE)});\n__r(${idByFile.get(POLYFILL_ERROR_GUARD)});\n__r(${idByFile.get(setupEnv)});\n__r(${idByFile.get(ENTRY)});\n})(typeof globalThis!=='undefined'?globalThis:global);\n`)
    const code = out.join('')
    const bytes = new TextEncoder().encode(code).length
    stats.transforms += transforms
    stats.cacheHits += cacheHits
    stats.lastTransformMs = Math.round(transformMs)
    stats.lastBuildMs = Math.round(performance.now() - t0)
    stats.modules = ordered.length
    log(`[rn] browser bundle: ${ordered.length} modules, ${bytes} bytes, ${transforms} transformed (${Math.round(transformMs)} ms), ${cacheHits} cached, ${stats.lastBuildMs} ms total`)
    return { code, bytes, modules: ordered.length, transforms, cacheHits, buildMs: stats.lastBuildMs, transformMs: stats.lastTransformMs }
  }

  return {
    async preload() {
      const t0 = performance.now()
      await ensureBrowserDeps()
      log(`[rn] browser packager ready in ${Math.round(performance.now() - t0)} ms`)
    },
    invalidate,
    build,
    get stats() { return { ...stats } },
  }
}
