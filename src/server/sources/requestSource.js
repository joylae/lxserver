const needle = require('needle')

function requestSource(method, url, data, options, callback) {
    const verb = method.toUpperCase();
    // Needle otherwise follows HEAD redirects with a full GET.
    if (verb === 'HEAD')
        options.follow_keep_method = true;
    const key = Object.keys(options.headers || {}).find(name => name.toLowerCase() === 'range');
    const range = verb === 'GET' && key && /^bytes=(\d+)-(\d+)$/i.exec(options.headers[key].trim());
    if (!range)
        return needle.request(method, url, data, options, callback);

    const start = Number(range[1]);
    const length = Number(range[2]) - start + 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(Number(range[2])) || length <= 0)
        throw new RangeError('Invalid byte range');

    // The callback API buffers the whole response before the sandbox sees it.
    const stream = needle.request(method, url, data, {
        ...options, parse_response: false, decode_response: false, read_timeout: options.response_timeout
    });
    let response;
    let received = 0;
    let finished = false;
    const chunks = [];
    function finish(err) {
        if (finished) return;
        finished = true;
        if (err || received === length) stream.request.abort();
        callback(err, response, err ? null : Buffer.concat(chunks, received));
    }
    stream.on('response', res => { response = res; });
    stream.on('error', finish);
    stream.once('done', finish);
    stream.on('data', chunk => {
        if (finished) return;
        if (response.statusCode === 200 && start !== 0)
            return finish(new Error('Upstream ignored nonzero byte range'));
        const part = chunk.subarray(0, length - received);
        chunks.push(part);
        received += part.length;
        if (received === length) finish(null);
    });
    return stream;
}

module.exports = requestSource
