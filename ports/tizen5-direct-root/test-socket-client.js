var net = require('net');
var cmd = new Buffer(process.env.CMD || 'id', 'utf8');
var timeout = parseInt(process.env.TIMEOUT || '5000', 10);
var req = new Buffer(8 + cmd.length);
req.writeUInt32BE(cmd.length, 0);
req.writeUInt32BE(timeout, 4);
cmd.copy(req, 8);
var buffer = new Buffer(0), done = false;
if (process.env.DROP === '1') process.setuid(5001);
var socket = net.connect({ path: '/opt/usr/home/owner/share/vetro-root/control.sock' });
socket.on('connect', function () { socket.write(req); });
socket.on('data', function (d) {
    buffer = Buffer.concat([buffer, d]);
    parse();
});
socket.on('error', function (e) { console.error('ERROR ' + e.message); process.exit(2); });
function parse() {
    if (done || buffer.length < 16) return;
    var code = buffer.readUInt32BE(0), flags = buffer.readUInt32BE(4);
    var ol = buffer.readUInt32BE(8), el = buffer.readUInt32BE(12);
    if (buffer.length < 16 + ol + el) return;
    done = true;
    console.log('code=' + code + ' flags=' + flags + ' outlen=' + ol + ' errlen=' + el);
    console.log('STDOUT:' + buffer.toString('utf8', 16, 16 + ol));
    console.log('STDERR:' + buffer.toString('utf8', 16 + ol, 16 + ol + el));
    socket.end();
}
