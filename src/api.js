const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function createApi(base, key, fetcher = fetch) {
    if (!base) throw new Error('Set HOTEL_API_URL in .env');
    if (!key || key === 'your_private_hotel_key') {
        throw new Error('Set HOTEL_API_KEY in .env');
    }

    let queue = Promise.resolve();
    let lastRequest = 0;
    let retryAfter = 0;
    const api = { time: null };

    function request(method, path, body) {
        const job = queue.then(async () => {
            await sleep(Math.max(0, lastRequest + 260 - Date.now(), retryAfter - Date.now()));
            lastRequest = Date.now();

            let response;
            try {
                response = await fetcher(base.replace(/\/+$/, '') + path, {
                method,
                headers: {
                    Authorization: `Bearer ${key}`,
                    'Content-Type': 'application/json'
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(method === 'GET' ? 3000 : 5000)
                });
            } catch (cause) {
                throw new Error(`${method} ${path}: ${cause.message}`);
            }

            if (response.status === 429) {
                const seconds = Number(response.headers.get('retry-after'));
                retryAfter = Date.now() + Math.max(1500, (seconds || 0) * 1000);
            }

            let data;
            try {
                data = await response.json();
            } catch {
                const error = new Error(`${method} ${path}: invalid JSON (HTTP ${response.status})`);
                error.status = response.status;
                throw error;
            }
            api.time = data.hotel_time ?? api.time;
            if (!response.ok || data.error || data.ok === false || data.success === false) {
                const detail = data.message || data.error || 'Request rejected';
                const error = new Error(`${method} ${path} (HTTP ${response.status}): ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
                error.status = response.status;
                throw error;
            }
            return data;
        });
        // A failed request should not stop the queue.
        queue = job.catch(() => {});
        return job;
    }

    api.get = async path => {
        try {
            return await request('GET', path);
        } catch (error) {
            // Retry a temporary failure on a critical read once, using the same queue.
            if (error.status === 503 && (path === '/rooms' || path.startsWith('/events'))) {
                return request('GET', path);
            }
            throw error;
        }
    };
    api.post = (path, body) => request('POST', path, body);
    return api;
}

module.exports = { createApi, sleep };
