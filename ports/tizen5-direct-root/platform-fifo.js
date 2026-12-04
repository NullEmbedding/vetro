'use strict';
// Direct-root platform adapter for the Tizen 5 Vetro port.
// The service keeps running on the TV's signed Node 4.4.3. A root-owned bash
// helper executes commands over two FIFOs; this module exposes the same
// start/status/execute/install contract as the stock adapter.

var fs = require('fs');
var path = require('path');
var DIR = '/opt/usr/home/owner/share/vetro-root';
var CMD = path.join(DIR, 'cmd');
var RES = path.join(DIR, 'res');

var cmdFd = null;
var resFd = null;
var connected = false;
var starting = null;
var seq = 0;
var pending = {};
var buffer = '';
var listeners = [];
var lastError = null;

function error(code, message) {
    var e = new Error(message || code);
    e.code = code;
    return e;
}

function smack() {
    try { return fs.readFileSync('/proc/self/attr/current', 'utf8').trim(); }
    catch (e) { return null; }
}

function identity() {
    return {
        pid: process.pid,
        uid: typeof process.getuid === 'function' ? process.getuid() : null,
        node: process.version,
        smack: smack()
    };
}

function state() {
    return {
        when: new Date().toISOString(),
        self: identity(),
        attempts: [],
        bootstrapLog: connected ? [{ t: Date.now(), event: 'direct-root', detail: 'fifo helper connected' }] : [],
        bootstrap: connected
            ? { step: 'direct-root', status: 'connected', detail: 'fifo helper', at: Date.now() }
            : { step: 'direct-root', status: lastError ? 'error' : 'starting', detail: lastError, at: Date.now() },
        rootBackendDetection: { backend: 'fifo-root', source: 'custom', platformVersion: '5.0' },
        prepared: connected,
        running: true,
        unsupported: false,
        rooting: {
            backend: 'fifo-root',
            phase: connected ? 'connected' : 'stopped',
            failure: connected ? null : (lastError ? { stage: 'direct-root', code: 'helperUnavailable' } : null)
        },
        sdbTunnel: { listening: false },
        agent: { connected: connected, uid: connected ? 0 : null },
        agentLog: [],
        timing: { firstConnect: connected ? 0 : null, reconnect: null, losses: 0 },
        channel: { type: 'fifo', cmd: CMD, res: RES },
        mode: 'tv-integration'
    };
}

function notify(value) {
    listeners.slice().forEach(function (fn) {
        try { fn(value); } catch (e) { /* listener errors are not protocol errors */ }
    });
}

function handleLine(line) {
    if (!line) return;
    var parts = line.split('|');
    if (parts.length < 5) return;
    var id = parts[0];
    var item = pending[id];
    if (!item) return;
    delete pending[id];
    clearTimeout(item.timer);
    var stdout = new Buffer(parts[3], 'base64').toString('utf8');
    var stderr = new Buffer(parts[4], 'base64').toString('utf8');
    item.resolve({
        exit_code: Number(parts[1]),
        stdout: stdout,
        stderr: stderr,
        timed_out: parts[2] === '1'
    });
}

function readLoop() {
    if (!resFd) return;
    var buf = new Buffer(65536);
    fs.read(resFd, buf, 0, buf.length, null, function (e, n) {
        if (e) {
            lastError = String(e.message || e);
            connected = false;
            notify(false);
            return;
        }
        if (n > 0) {
            buffer += buf.toString('utf8', 0, n);
            var idx;
            while ((idx = buffer.indexOf('\n')) >= 0) {
                var line = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 1);
                handleLine(line);
            }
        }
        readLoop();
    });
}

function openFifos() {
    return new Promise(function (resolve, reject) {
        fs.open(CMD, 'r+', function (e, fd) {
            if (e) return reject(e);
            cmdFd = fd;
            fs.open(RES, 'r+', function (e2, fd2) {
                if (e2) {
                    try { fs.close(cmdFd); } catch (ignore) {}
                    cmdFd = null;
                    return reject(e2);
                }
                resFd = fd2;
                resolve();
            });
        });
    });
}

function start() {
    if (connected) return Promise.resolve(state());
    if (starting) return starting;
    starting = new Promise(function (resolve, reject) {
        var attempts = 0;
        function attempt() {
            attempts++;
            openFifos().then(function () {
                connected = true;
                lastError = null;
                starting = null;
                readLoop();
                notify(true);
                resolve(state());
            }, function (e) {
                lastError = String(e.message || e);
                if (attempts >= 60) {
                    starting = null;
                    return reject(error('helper-unavailable', lastError));
                }
                setTimeout(attempt, 1000);
            });
        }
        attempt();
    });
    return starting;
}

function stop() {
    connected = false;
    starting = null;
    if (cmdFd !== null) { try { fs.close(cmdFd); } catch (e) {} cmdFd = null; }
    if (resFd !== null) { try { fs.close(resFd); } catch (e) {} resFd = null; }
    Object.keys(pending).forEach(function (id) {
        clearTimeout(pending[id].timer);
        pending[id].reject(error('stopped', 'direct-root helper stopped'));
        delete pending[id];
    });
    notify(false);
}

function send(cmd, timeoutMs) {
    return new Promise(function (resolve, reject) {
        if (!connected || cmdFd === null) return reject(error('no-root-agent', 'no root helper connected'));
        var id = String(++seq);
        var timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 30000;
        var b64 = new Buffer(String(cmd), 'utf8').toString('base64');
        var line = id + '|' + timeout + '|' + b64 + '\n';
        var buf = new Buffer(line, 'utf8');
        var timer = setTimeout(function () {
            if (!pending[id]) return;
            delete pending[id];
            reject(error('timeout', 'direct-root command timeout'));
        }, timeout + 5000);
        pending[id] = { resolve: resolve, reject: reject, timer: timer };
        fs.write(cmdFd, buf, 0, buf.length, null, function (e) {
            if (e) {
                clearTimeout(timer);
                delete pending[id];
                reject(e);
            }
        });
    });
}

var queue = Promise.resolve();
function execute(cmd, timeoutMs) {
    if (!connected) return Promise.reject(error('no-root-agent', 'no root helper connected'));
    var result = queue.then(function () { return send(cmd, timeoutMs); });
    queue = result.catch(function () {});
    return result;
}

function install(packageId, wgtPath) {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(String(packageId || ''))) return Promise.reject(error('invalid-package', 'invalid package ID'));
    if (!/^\/[A-Za-z0-9_./-]+\.wgt$/.test(String(wgtPath || '')) || /\/\.\.\//.test(wgtPath)) return Promise.reject(error('invalid-package', 'invalid WGT path'));
    return execute('/usr/bin/pkgcmd -i -t wgt -p ' + wgtPath + ' --global', 120000);
}

function setApplicationsEnabled(appIds, enabled) {
    try {
        var commands = require('./debloat-commands.js');
        var cmd = enabled ? commands.enableCommand(appIds) : commands.disableCommand(appIds);
        return execute(cmd, 60000);
    } catch (e) {
        return Promise.reject(e);
    }
}

function sdbAccess() {
    return { available: false, enabled: false, active: false, port: null };
}
function setSdbAccess() {
    return Promise.reject(error('sdb-unavailable', 'SDB access is unavailable in the direct-root adapter'));
}
function onAgent(fn) {
    if (typeof fn === 'function') {
        listeners.push(fn);
        if (connected) setTimeout(function () { try { fn(true); } catch (e) {} }, 0);
    }
}
function retryNow() {
    if (!connected) start().catch(function () {});
}
function noop() {}

module.exports = {
    start: start,
    stop: stop,
    status: state,
    execute: execute,
    onAgent: onAgent,
    retryNow: retryNow,
    sdbAccess: sdbAccess,
    setSdbAccess: setSdbAccess,
    install: install,
    setApplicationsEnabled: setApplicationsEnabled,
    setRootBackend: noop,
    setRootBackendFromPlatformVersion: noop
};
