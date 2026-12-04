'use strict';
// Unix-socket direct-root adapter for the Tizen 5 Vetro port.
// The signed Node 4.4.3 service talks to a root-owned helper over a Unix
// socket. The helper enforces peer UID/SMACK and process-group timeouts.

var fs = require('fs');
var net = require('net');
var SOCKET = '/opt/usr/home/owner/share/vetro-root/control.sock';
var MAX_RESPONSE = 8 * 1024 * 1024;

var socket = null;
var connected = false;
var starting = null;
var stopped = false;
var retryTimer = null;
var lastError = null;
var pending = null;
var buffer = new Buffer(0);
var listeners = [];
var queue = Promise.resolve();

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
        bootstrapLog: connected ? [{ t: Date.now(), event: 'socket-root', detail: 'helper connected' }] : [],
        bootstrap: connected
            ? { step: 'socket-root', status: 'connected', detail: SOCKET, at: Date.now() }
            : { step: 'socket-root', status: lastError ? 'error' : 'starting', detail: lastError, at: Date.now() },
        rootBackendDetection: { backend: 'socket-root', source: 'custom', platformVersion: '5.0' },
        prepared: connected,
        running: true,
        unsupported: false,
        rooting: {
            backend: 'socket-root',
            phase: connected ? 'connected' : 'stopped',
            failure: connected ? null : (lastError ? { stage: 'socket-root', code: 'helperUnavailable' } : null)
        },
        sdbTunnel: { listening: false },
        agent: { connected: connected, uid: connected ? 0 : null },
        agentLog: [],
        timing: { firstConnect: connected ? 0 : null, reconnect: null, losses: 0 },
        channel: { type: 'unix', path: SOCKET },
        mode: 'tv-integration'
    };
}

function notify(value) {
    listeners.slice().forEach(function (fn) {
        try { fn(value); } catch (e) { /* listener errors are not protocol errors */ }
    });
}

function clearPending(reason) {
    if (!pending) return;
    var item = pending;
    pending = null;
    clearTimeout(item.timer);
    item.reject(reason instanceof Error ? reason : error('helper-disconnected', String(reason || 'helper disconnected')));
}

function handleData(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
        if (buffer.length < 16) return;
        var code = buffer.readUInt32BE(0);
        var flags = buffer.readUInt32BE(4);
        var outLength = buffer.readUInt32BE(8);
        var errLength = buffer.readUInt32BE(12);
        if (outLength + errLength > MAX_RESPONSE) {
            lastError = 'invalid helper response length';
            if (socket) socket.destroy();
            return;
        }
        if (buffer.length < 16 + outLength + errLength) return;
        var stdout = buffer.slice(16, 16 + outLength).toString('utf8');
        var stderr = buffer.slice(16 + outLength, 16 + outLength + errLength).toString('utf8');
        buffer = buffer.slice(16 + outLength + errLength);
        if (pending) {
            var item = pending;
            pending = null;
            clearTimeout(item.timer);
            item.resolve({
                exit_code: code,
                stdout: stdout,
                stderr: stderr,
                timed_out: !!(flags & 1)
            });
        }
    }
}

function scheduleReconnect() {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(function () {
        retryTimer = null;
        if (stopped || connected) return;
        connectOnce().catch(function () { scheduleReconnect(); });
    }, 1000);
}

function connectOnce() {
    return new Promise(function (resolve, reject) {
        if (stopped) return reject(error('stopped', 'adapter stopped'));
        if (socket) {
            try { socket.destroy(); } catch (e) {}
            socket = null;
        }
        var settled = false;
        var connection = net.connect({ path: SOCKET });
        socket = connection;
        connection.on('connect', function () {
            if (settled) return;
            settled = true;
            connected = true;
            lastError = null;
            buffer = new Buffer(0);
            notify(true);
            resolve();
        });
        connection.on('data', handleData);
        connection.on('error', function (e) {
            lastError = e && e.message ? e.message : String(e);
            if (!settled) {
                settled = true;
                reject(error('helper-unavailable', lastError));
            }
        });
        connection.on('close', function () {
            var was = connected;
            connected = false;
            socket = null;
            clearPending(error('helper-disconnected', 'root helper disconnected'));
            if (was) notify(false);
            if (!settled) {
                settled = true;
                reject(error('helper-unavailable', lastError || 'helper connection closed'));
            }
            if (!stopped) scheduleReconnect();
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
            stopped = false;
            connectOnce().then(function () {
                starting = null;
                resolve(state());
            }, function (e) {
                lastError = e && e.message ? e.message : String(e);
                if (attempts >= 60) {
                    starting = null;
                    reject(error('helper-unavailable', lastError));
                    return;
                }
                setTimeout(attempt, 1000);
            });
        }
        attempt();
    });
    return starting;
}

function sendCommand(command, timeoutMs) {
    return new Promise(function (resolve, reject) {
        if (!connected || !socket) return reject(error('no-root-agent', 'no root helper connected'));
        var timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 30000;
        var commandBuffer = new Buffer(String(command), 'utf8');
        var request = new Buffer(8 + commandBuffer.length);
        request.writeUInt32BE(commandBuffer.length, 0);
        request.writeUInt32BE(timeout, 4);
        commandBuffer.copy(request, 8);
        pending = {
            resolve: resolve,
            reject: reject,
            timer: setTimeout(function () {
                if (!pending) return;
                pending = null;
                reject(error('timeout', 'root helper command timeout'));
                if (socket) socket.destroy();
            }, timeout + 5000)
        };
        socket.write(request, function (e) {
            if (!e || !pending) return;
            var item = pending;
            pending = null;
            clearTimeout(item.timer);
            reject(e);
        });
    });
}

function execute(command, timeoutMs) {
    if (!connected) return Promise.reject(error('no-root-agent', 'no root helper connected'));
    var result = queue.then(function () { return sendCommand(command, timeoutMs); });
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
        var command = enabled ? commands.enableCommand(appIds) : commands.disableCommand(appIds);
        return execute(command, 60000);
    } catch (e) {
        return Promise.reject(e);
    }
}

function sdbAccess() {
    return { available: false, enabled: false, active: false, port: null };
}
function setSdbAccess() {
    return Promise.reject(error('sdb-unavailable', 'SDB access is unavailable in the socket-root adapter'));
}
function onAgent(fn) {
    if (typeof fn === 'function') {
        listeners.push(fn);
        if (connected) setTimeout(function () { try { fn(true); } catch (e) {} }, 0);
    }
}
function retryNow() {
    if (!connected) {
        starting = null;
        connectOnce().catch(function () { scheduleReconnect(); });
    }
}
function stop() {
    stopped = true;
    starting = null;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    clearPending(error('stopped', 'adapter stopped'));
    if (socket) {
        try { socket.destroy(); } catch (e) {}
        socket = null;
    }
    connected = false;
    notify(false);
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
