#!/usr/bin/env node
// plugins/sidekick/verify/bench-hooks.js
// What hooks/stop-hook.js costs each tool call. It is the one synchronous hook (PreToolUse): every tool
// call waits for a node start, a stdin read and one local GET. Spec §4.5 asks for the measured number.
// Two cases: nothing listening (most sessions), and a bridge that answers at once.
'use strict'
const http = require('http')
const path = require('path')
const { execFileSync, spawn } = require('child_process')

const HOOK = path.join(__dirname, '../hooks/stop-hook.js')
const RUNS = Number(process.env.RUNS || 20)
const PAYLOAD = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo hi' }, cwd: process.cwd() })

function time(port) {
  const ms = []
  for (let i = 0; i < RUNS; i += 1) {
    const started = process.hrtime.bigint()
    execFileSync(process.execPath, [HOOK], { input: PAYLOAD, env: { ...process.env, SIDEKICK_PORT: String(port) } })
    ms.push(Number(process.hrtime.bigint() - started) / 1e6)
  }
  ms.sort((a, b) => a - b)
  return { median: ms[Math.floor(ms.length / 2)].toFixed(1), p90: ms[Math.floor(ms.length * 0.9)].toFixed(1) }
}

async function main() {
  // A free port with nothing on it: bind, read the port, close.
  const probe = http.createServer()
  await new Promise((r) => probe.listen(0, '127.0.0.1', r))
  const freePort = probe.address().port
  await new Promise((r) => probe.close(r))
  const nothing = time(freePort)

  // execFileSync blocks this process's event loop, so the fake bridge runs in a child process.
  const child = spawn(process.execPath, ['-e', "require('http').createServer((q,s)=>{s.writeHead(200,{'content-type':'application/json'});s.end('{\"stop\":false}')}).listen(0,'127.0.0.1',function(){console.log(this.address().port)})"])
  const port = await new Promise((r) => child.stdout.once('data', (d) => r(Number(String(d).trim()))))
  const answered = time(port)
  child.kill()

  process.stdout.write(`stop-hook, ${RUNS} runs each, node ${process.version}\n`)
  process.stdout.write(`  nothing listening:   median ${nothing.median} ms, p90 ${nothing.p90} ms\n`)
  process.stdout.write(`  bridge answers:      median ${answered.median} ms, p90 ${answered.p90} ms\n`)
}

main().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exit(1) })
