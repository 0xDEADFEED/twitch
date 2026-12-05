const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const userscript = readFileSync(join(__dirname, 'twitch.user.js'), 'utf8');
const endpoint = 'https://gql.twitch.tv/gql';
const twitchBlob = 'blob:https://www.twitch.tv/player';
const twitchWorker = `
    self.requestToken = () => getAccessToken("test_channel", "site-PS4");
    self.scanPlaylist = (playlist) => stripAdSegments(playlist, false, createStreamInfo("test_channel", "", ""));
`;
const authorization = 'OAuth test-value';

function startPage(path = '/test_channel') {
    const location = new URL('https://www.twitch.tv' + path);
    const network = [];
    const blobReads = [];
    const blobs = new Map();
    const pageMessages = [];
    const workerMessages = [];

    class PageUrl extends URL {
        static createObjectURL(blob) {
            const url = 'blob:https://www.twitch.tv/generated-' + blobs.size;
            blobs.set(url, blob);
            return url;
        }

        static revokeObjectURL(url) {
            blobs.delete(url);
        }
    }

    class PageWorker {
        handlers = new Map();

        constructor(url) {
            this.url = url;
        }

        addEventListener(type, handler) {
            const handlers = this.handlers.get(type) ?? [];
            handlers.push(handler);
            this.handlers.set(type, handlers);
        }

        async receive(data) {
            for (const handler of this.handlers.get('message') ?? []) {
                await handler({ data });
            }
        }

        postMessage(data) {
            pageMessages.push(structuredClone(data));
            this.onPageMessage?.(data);
        }
    }

    class PageRequest {
        open(method, url) {
            this.url = url;
        }

        overrideMimeType() {}

        send() {
            blobReads.push(this.url);
            assert.equal(this.url, twitchBlob);
            this.status = 200;
            this.responseText = twitchWorker;
        }
    }

    async function fetch(url, options) {
        network.push({ url, options });
        return new Response(JSON.stringify({
            data: { streamPlaybackAccessToken: { value: 'test-stream-token' } }
        }));
    }

    const browserGlobals = {
        URL: PageUrl,
        Headers, Request, Response, Blob, AbortController, atob,
        crypto: webcrypto,
        fetch,
        console: { log() {}, error() {} },
        setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}
    };
    const page = vm.createContext({
        ...browserGlobals,
        Worker: PageWorker,
        XMLHttpRequest: PageRequest,
        location,
        document: {
            location,
            readyState: 'loading',
            addEventListener() {},
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; }
        },
        navigator: { onLine: true },
        localStorage: { getItem() { return null; } },
        frameElement: null,
        addEventListener() {}
    });
    page.window = page;
    vm.runInContext(userscript, page, { filename: 'twitch.user.js' });

    async function startPlayer() {
        const worker = new page.Worker(twitchBlob);
        const source = await blobs.get(worker.url).text();
        let onPageMessage;
        const player = vm.createContext({
            ...browserGlobals,
            addEventListener(type, handler) {
                if (type === 'message') onPageMessage = handler;
            },
            postMessage(data) {
                workerMessages.push(structuredClone(data));
                return worker.receive(data);
            }
        });
        player.self = player;
        worker.onPageMessage = (data) => onPageMessage({ data });
        vm.runInContext(source, player, { filename: 'player-worker.js' });
        return { worker, player, source };
    }

    return { page, network, blobReads, pageMessages, workerMessages, startPlayer };
}

test('keeps session headers in the page closure and uses them for Twitch playback only', async () => {
    const browser = startPage();
    const { page, network, pageMessages, workerMessages } = browser;

    await page.fetch(new Request(endpoint, {
        method: 'POST',
        headers: {
            'Authorization': authorization,
            'Device-ID': 'test-device',
            'Client-Integrity': 'test-integrity',
            'Client-Session-Id': 'test-session',
            'Client-Version': 'test-version'
        }
    }));
    await page.fetch('https://example.invalid/gql?source=gql.twitch.tv', {
        headers: { Authorization: 'OAuth ignored' }
    });

    const { player, source } = await browser.startPlayer();
    const response = await player.requestToken();
    assert.equal((await response.json()).data.streamPlaybackAccessToken.value, 'test-stream-token');
    assert.equal(page.AuthorizationHeader, undefined);
    assert.equal(page.GQLDeviceID, undefined);
    assert.equal(page.ClientSession, undefined);
    assert.equal(page.realFetch, undefined);
    assert.ok(!source.includes(authorization));
    assert.ok(!JSON.stringify(pageMessages).includes(authorization));

    assert.equal(workerMessages[0].key, 'PlaybackTokenRequest');
    assert.deepEqual(Object.keys(workerMessages[0].value).sort(), ['channelName', 'id', 'platform', 'playerType']);
    const request = network.at(-1);
    assert.equal(request.url, endpoint);
    assert.equal(request.options.method, 'POST');
    assert.equal(request.options.redirect, 'error');
    assert.equal(request.options.credentials, 'omit');
    assert.equal(request.options.headers.Authorization, authorization);
    assert.equal(request.options.headers['X-Device-Id'], 'test-device');
    assert.equal(request.options.headers['Client-Integrity'], 'test-integrity');
    assert.equal(request.options.headers['Client-Session-Id'], 'test-session');
    assert.equal(request.options.headers['Client-Version'], 'test-version');

    const body = JSON.parse(request.options.body);
    assert.equal(body.operationName, 'PlaybackAccessToken');
    assert.deepEqual(body.variables, {
        isLive: true, login: 'test_channel', isVod: false, vodID: '', playerType: 'site', platform: 'ps4'
    });
});

test('accepts only same-origin blob workers and validates playback requests', async () => {
    const browser = startPage();
    const { page, blobReads, network, pageMessages } = browser;
    const skipped = [
        'https://www.twitch.tv/worker.js',
        'blob:https://player.twitch.tv/another-origin',
        'blob:https://example.invalid/foreign'
    ];
    for (const url of skipped) {
        assert.equal(new page.Worker(url).url, url);
    }
    assert.deepEqual(blobReads, []);

    const { worker, player } = await browser.startPlayer();
    assert.deepEqual(blobReads, [twitchBlob]);
    await worker.receive({
        key: 'PlaybackTokenRequest',
        value: { id: 'invalid', channelName: '', playerType: 'site', platform: 'web' }
    });
    assert.equal(network.length, 0);
    assert.equal(pageMessages.at(-1).value.error, 'Invalid playback token request');

    await player.requestToken();
    assert.equal(network.at(-1).url, endpoint);
    assert.equal(network.at(-1).options.headers.Authorization, undefined);
    assert.match(network.at(-1).options.headers['X-Device-Id'], /^[a-f0-9]{32}$/);
});

test('keeps live media and replaces a marked ad segment in the player worker', async () => {
    const browser = startPage();
    const { player } = await browser.startPlayer();
    const adSegment = 'https://video.example.invalid/ad.ts';
    const liveSegment = 'https://video.example.invalid/live.ts';
    player.scanPlaylist([
        '#EXTM3U',
        '#EXT-X-CUE-OUT:10',
        '#EXTINF:10,ad',
        adSegment,
        '#EXT-X-CUE-IN',
        '#EXTINF:2,live',
        liveSegment
    ].join('\n'));

    const ad = await player.fetch(adSegment);
    assert.equal(ad.headers.get('Content-Type'), 'video/mp4');
    assert.equal(browser.network.length, 0);
    await player.fetch(liveSegment);
    assert.equal(browser.network.at(-1).url, liveSegment);
});

test('continues blocking replay ad requests on the known ad hosts', async () => {
    const { page, network } = startPage('/videos/1234');
    await assert.rejects(page.fetch('https://edge.ads.twitch.tv/ad'), { name: 'TypeError' });
    assert.equal(network.length, 0);
    await page.fetch('https://example.invalid/video');
    assert.equal(network.length, 1);
});
