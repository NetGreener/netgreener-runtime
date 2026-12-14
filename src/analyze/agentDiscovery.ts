/** Local syntax only. Do not load the target's modules, plugins or tsconfig. */
import { closeSync, openSync, readSync, realpathSync } from 'node:fs'
import { join, relative, isAbsolute, sep } from 'node:path'
import { createHash } from 'node:crypto'
import type * as TS from 'typescript'

import { parseSource } from './astDetectors.js'
import { tryLoadTypescript, type TypescriptApi } from './loadTypescript.js'
import { listCandidateSourceFiles } from './projectScan.js'
import { languageForPath } from './resourceFindingCandidate.js'

type Site = {
  path: string
  line: number
  column: number
  language: 'javascript' | 'typescript'
  kind: 'definition' | 'candidate' | 'entry_point' | 'instrumentation' | 'worker' |
    'mcp_tool' | 'mcp_call' | 'mcp_dispatch' | 'api_client' | 'api_call'
  framework: string
  evidence: string
  identity: 'none' | 'literal' | 'dynamic'
}

export type AgentDiscoveryReport = {
  schema_version: 1
  scope: 'local_source'
  analyzer: 'node'
  scan_status: 'partial' | 'scanned' | 'no_sources'
  files_scanned: number
  skipped: number
  issues: {path: string; reason: string}[]
  sites: Site[]
}

const constructors = new Map([
  ['@openai/agents.Agent', 'openai-agents'],
  ['@google/adk.LlmAgent', 'google-adk'],
  ['@strands-agents/sdk.Agent', 'strands'],
])
const factories = new Map([
  ['@openai/agents.Agent.create', 'openai-agents'],
  ['langchain.createAgent', 'langchain'],
])
const clients = new Map([
  ['openai', 'openai'], ['openai.OpenAI', 'openai'], ['openai.AzureOpenAI', 'azure-openai'],
  ['@anthropic-ai/sdk', 'anthropic'], ['@anthropic-ai/sdk.Anthropic', 'anthropic'],
  ['@google/genai.GoogleGenAI', 'google-genai'],
  ['@aws-sdk/client-bedrock-runtime.BedrockRuntimeClient', 'bedrock'],
])
const mcpServer = '@modelcontextprotocol/sdk/server/mcp.js.McpServer'
const mcpClient = '@modelcontextprotocol/sdk/client/index.js.Client'
const maxSites = 2000
const maxBytes = 512 * 1024

function scanFile(ts: TypescriptApi, sf: TS.SourceFile, path: string, report: AgentDiscoveryReport): boolean {
  let bindings = new Map<string, string>()
  const language = languageForPath(path)
  const start = report.sites.length
  let truncated = false
  let list = false
  let call: TS.Node | undefined
  let endpoint: TS.Node | undefined
  let toolSchema = false
  let custom: { model: boolean; continuation: boolean } | undefined
  const candidates = new Set<TS.Node>()

  function add(node: TS.Node, kind: Site['kind'], framework: string, evidence: string, identity: Site['identity'] = 'none') {
    if (report.sites.length >= maxSites) {
      truncated = true
      return
    }
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    report.sites.push({ path, line: line + 1, column: character + 1, language, kind, framework, evidence, identity })
  }

  function resolve(expr: TS.Expression): string {
    if (ts.isIdentifier(expr)) return bindings.get(expr.text) || ''
    if (ts.isPropertyAccessExpression(expr)) {
      const base = resolve(expr.expression)
      return base ? base + '.' + expr.name.text : ''
    }
    if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'require'
        && !bindings.has('require') && expr.arguments.length === 1 && ts.isStringLiteral(expr.arguments[0])) {
      return expr.arguments[0].text
    }
    return ''
  }

  function bind(name: TS.BindingName, value: string) {
    if (ts.isIdentifier(name)) bindings.set(name.text, value)
    else for (const item of name.elements) {
      if (ts.isOmittedExpression(item)) continue
      const prop = item.propertyName ?? item.name
      bind(item.name, value && ts.isIdentifier(prop) ? value + '.' + prop.text : '')
    }
  }

  function optionIdentity(options: TS.Expression | undefined, boundary: boolean): Site['identity'] {
    if (!options) return boundary ? 'dynamic' : 'none'
    if (!ts.isObjectLiteralExpression(options)) return 'dynamic'
    let literalId = false
    for (const p of options.properties) {
      if (!p.name || ts.isComputedPropertyName(p.name)) return 'dynamic'
      if (!ts.isIdentifier(p.name) && !ts.isStringLiteral(p.name)) continue
      const key = p.name.text
      if (boundary ? key === 'agentId' || key === 'agentVersion' : key === 'name') {
        if (!ts.isPropertyAssignment(p) || !ts.isStringLiteralLike(p.initializer) || !p.initializer.text) return 'dynamic'
        if (key === 'agentId') literalId = true
      }
    }
    return boundary ? (literalId ? 'literal' : 'dynamic') : 'none'
  }

  function visit(node: TS.Node): void {
    if (truncated || ts.isTypeNode(node)) return
    if (ts.isImportDeclaration(node)) {
      const imp = node.importClause
      if (!imp || imp.isTypeOnly || !ts.isStringLiteral(node.moduleSpecifier)) return
      const pkg = node.moduleSpecifier.text
      if (imp.name) bind(imp.name, pkg)
      const named = imp.namedBindings
      if (named && ts.isNamespaceImport(named)) bind(named.name, pkg)
      else if (named) for (const part of named.elements) {
        if (!part.isTypeOnly) bind(part.name, pkg + '.' + (part.propertyName ?? part.name).text)
      }
      return
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      if (/(?:^|\/)worker\.[cm]?[jt]s$/i.test(path) && ['start', 'run', 'main'].includes(node.name.text) && node.body) {
        add(node, 'worker', 'custom', 'worker_function')
      }
      bind(node.name, '')
    }
    if (ts.isClassDeclaration(node) && node.name) bind(node.name, '')
    if (ts.isFunctionLike(node) || ts.isBlock(node) || ts.isCatchClause(node)) {
      const outer = bindings
      bindings = new Map(outer)
      if (ts.isFunctionLike(node)) for (const param of node.parameters) bind(param.name, '')
      const previous = custom
      const method = ts.isMethodDeclaration(node) && ts.isClassLike(node.parent)
        && ts.isIdentifier(node.name) && ['step', 'run', 'invoke'].includes(node.name.text)
      if (method) custom = { model: false, continuation: false }
      ts.forEachChild(node, visit)
      if (method && custom?.model && custom.continuation) {
        if (!candidates.has(node.parent)) {
          add(node.parent, 'candidate', 'custom', 'model_with_tool_continuation')
          candidates.add(node.parent)
        }
        add(node, 'entry_point', 'custom', 'model_with_tool_continuation')
      }
      custom = previous
      bindings = outer
      return
    }
    if (ts.isVariableDeclaration(node)) {
      const init = node.initializer
      if (init) visit(init)
      let bound = ''
      if (init && (ts.isNewExpression(init) || ts.isCallExpression(init))) {
        const target = resolve(init.expression)
        if ((ts.isNewExpression(init) ? constructors : factories).has(target) ||
            (ts.isNewExpression(init) && [mcpServer, mcpClient, '@openai/agents.Runner'].includes(target))) {
          bound = target + '()'
        } else if (ts.isCallExpression(init)) bound = resolve(init)
      }
      bind(node.name, bound)
      return
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      bind(node.left, '')
    }
    if (ts.isStringLiteral(node)) {
      if (custom && ['function_call_output', 'tool_result'].includes(node.text)) custom.continuation = true
      if (node.text === 'tools/list') list = true
      if (node.text === 'tools/call') call = node
      if (node.text === 'https://api.anthropic.com/v1/messages') endpoint = node
    }
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'tools'
        && ts.isArrayLiteralExpression(node.initializer)) toolSchema = true
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = resolve(node.expression)
      const construct = ts.isNewExpression(node)
      const framework = (construct ? constructors : factories).get(name)
      const options = node.arguments?.[0]
      if (framework) {
        add(node, 'definition', framework, 'imported_factory', optionIdentity(options, false))
      } else if (construct && clients.has(name)) {
        add(node, 'api_client', clients.get(name)!, 'client_constructor')
      } else if (construct && name === 'bullmq.Worker') {
        add(node, 'worker', 'bullmq', 'worker_constructor')
      } else if (!construct) {
        const [receiver, method] = [name.slice(0, name.lastIndexOf('.')), name.slice(name.lastIndexOf('.') + 1)]
        const instance = receiver.endsWith('()') ? receiver.slice(0, -2) : ''
        const agent = constructors.get(instance) || factories.get(instance)
        if (name === '@netgreener/runtime.runAgentExecution') {
          add(node, 'instrumentation', 'netgreener', 'execution_boundary', optionIdentity(options, true))
        } else if (name === '@openai/agents.run' || name === '@openai/agents.Runner().run') {
          add(node, 'entry_point', 'openai-agents', 'runner_call')
        } else if (agent && ['invoke', 'run'].includes(method)) {
          add(node, 'entry_point', agent, 'instance_call')
        } else if (instance === mcpServer && ['tool', 'registerTool'].includes(method)) {
          add(node, 'mcp_tool', 'mcp', 'tool_registration', options && ts.isStringLiteralLike(options) ? 'none' : 'dynamic')
        } else if (instance === mcpClient && method === 'callTool') {
          add(node, 'mcp_call', 'mcp', 'tool_call')
        } else if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'callTool' &&
            options && ts.isObjectLiteralExpression(options) &&
            ['model', 'tool'].every(key => options.properties.some(p =>
              p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key))) {
          add(node, 'api_call', 'model-api', 'model_tool_request')
        } else if (ts.isPropertyAccessExpression(node.expression) &&
            /\.(responses\.create|chat\.completions\.create|messages\.create|models\.generateContent)$/.test(node.expression.getText(sf))) {
          if (custom) custom.model = true
          add(node, 'api_call', 'model-api', 'model_method')
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  try {
    visit(sf)
    if (call && list) add(call, 'mcp_dispatch', 'mcp', 'protocol_methods', 'dynamic')
    if (endpoint && toolSchema) add(endpoint, 'api_client', 'anthropic', 'endpoint_and_tool_schema')
    return !truncated
  } catch (error) {
    report.sites.length = start
    throw error
  }
}

export function discoverAgents(projectDir: string): AgentDiscoveryReport {
  const report: AgentDiscoveryReport = {
    schema_version: 1, scope: 'local_source', analyzer: 'node', scan_status: 'no_sources',
    files_scanned: 0, skipped: 0, issues: [], sites: [],
  }
  function skip(path: string, reason: string) {
    report.skipped++
    if (reason !== 'excluded' || path === '.') report.scan_status = 'partial'
    if (report.issues.length < 200) report.issues.push({ path, reason })
  }
  const ts = tryLoadTypescript()
  if (!ts) {
    skip('.', 'parser_unavailable')
    return report
  }
  let root: string
  try {
    root = realpathSync(projectDir)
  } catch {
    skip('.', 'unreadable')
    return report
  }
  const paths = listCandidateSourceFiles(root, {
    extensions: ['.js', '.jsx', '.cjs', '.mjs', '.ts', '.tsx', '.cts', '.mts'],
    exclude: (name, dir) => dir ? /^(test|tests|__tests__|fixtures|vendor)$/i.test(name)
      : name.startsWith('.') || /(?:^|\.)(?:test|spec|d)\.[mc]?[jt]sx?$/i.test(name),
    onSkip: skip,
  })
  const data = Buffer.alloc(maxBytes + 1)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  for (const path of paths) {
    let length = 0
    try {
      const absolute = realpathSync(join(root, path))
      const rel = relative(root, absolute)
      if (rel.startsWith('..' + sep) || isAbsolute(rel) || rel === '..') {
        skip(path, 'link')
        continue
      }
      const fd = openSync(absolute, 'r')
      try {
        while (length < data.length) {
          const n = readSync(fd, data, length, data.length - length, null)
          if (!n) break
          length += n
        }
      } finally {
        closeSync(fd)
      }
    } catch {
      skip(path, 'unreadable')
      continue
    }
    if (length > maxBytes) {
      skip(path, 'size_limit')
      continue
    }
    try {
      const sf = parseSource(ts, decoder.decode(data.subarray(0, length)), path)
      if (!sf) {
        skip(path, 'parse_error')
        continue
      }
      const complete = scanFile(ts, sf, path, report)
      report.files_scanned++
      if (!complete) {
        skip(path, 'site_limit')
        break
      }
    } catch {
      skip(path, 'parse_error')
    }
  }
  if (report.files_scanned && report.scan_status !== 'partial') report.scan_status = 'scanned'
  report.sites.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind))
  return report
}
/** One-based indexes refer to the sorted local report. Paths stay local. */
export function releaseComponent(report: AgentDiscoveryReport) {
  const sites = report.sites.flatMap(({ path, line, column, language, kind, framework, identity }, index) => {
    if (!['candidate', 'definition', 'instrumentation'].includes(kind)) return []
    const location = JSON.stringify([path, line, column, language, kind, framework])
    const site_id = createHash('sha256').update(location, 'utf8').digest('hex')
    return [{ site_id, site_number: index + 1, language, kind, framework, identity }]
  })
  const { analyzer, scan_status, files_scanned, skipped } = report
  return { analyzer, scan_status, files_scanned, skipped, scanned_at: new Date().toISOString(), sites }
}
