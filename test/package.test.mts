/**
 * Packaging and release consistency.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const root = new URL('../', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))

describe('package', () => {
    it('is named so PeerTube treats it as a plugin', () => {
        assert.match(pkg.name, /^peertube-plugin-/)
    })

    it('declares the PeerTube engine and the library entry point', () => {
        assert.ok(pkg.engine?.peertube, 'engine.peertube')
        assert.equal(pkg.library, './dist/main.js')
        assert.ok(existsSync(new URL(pkg.library, root)), 'build output exists')
    })

    it('publishes dist', () => {
        assert.deepEqual(pkg.files, ['/dist'])
    })

    it('exports register and unregister', () => {
        const plugin = require('../dist/main.js')
        assert.equal(typeof plugin.register, 'function')
        assert.equal(typeof plugin.unregister, 'function')
    })

    it('the built plugin only requires node built-in modules (no runtime dependency is installed)', () => {
        const source = readFileSync(new URL(pkg.library, root), 'utf8')
        const required = [...source.matchAll(/require\("([^"]+)"\)/g)].map(m => m[1])
        assert.ok(required.length > 0)
        for (const module of required) {
            assert.ok(require('node:module').builtinModules.includes(module.replace(/^node:/, '')), `${module} is not a built-in module`)
        }
        assert.equal(pkg.dependencies, undefined)
    })

    it('has a CHANGELOG section for the current version', () => {
        const changelog = readFileSync(new URL('CHANGELOG.md', root), 'utf8')
        assert.match(changelog, new RegExp(`^## ${pkg.version.replaceAll('.', '\\.')} - \\d{4}-\\d{2}-\\d{2}$`, 'm'))
    })
})
