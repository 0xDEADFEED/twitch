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
    self.registerPlaylist = (url, backupUrl, usherParams = "", useAllMethods = false) => {
        const info = createStreamInfo("test_channel", "", usherParams);
        info.Urls[url] = { Resolution: '640x360', FrameRate: 30, Codecs: 'avc1.4d401e' };
        info.BackupEncodingsM3U8Cache.site = [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:RESOLUTION=640x360,FRAME-RATE=30,CODECS="avc1.4d401e"',
            backupUrl
        ].join('\\n');
        StreamInfosByUrl[url] = info;
        if (!useAllMethods) {
            BackupMethods = BackupMethods.filter(method => method.tier === 'preferred' ||
                method.tier === 'last' || method.id === 'site');
            PreferLowQualityBackup = false;
        }
    };
`;
const authorization = 'OAuth test-value';

test('keeps Tampermonkey update metadata in sync with the install file', () => {
    const metadata = readFileSync(join(__dirname, 'twitch.meta.js'), 'utf8').replace(/\r\n/g, '\n');
    const header = userscript.replace(/\r\n/g, '\n').match(/^\/\/ ==UserScript==[\s\S]*?^\/\/ ==\/UserScript==/m);
    assert.ok(header);
    assert.equal(metadata.trimEnd(), header[0]);
});

function startPage(path = '/test_channel', media = new Map(), timers = { setTimeout() {}, clearTimeout() {} }, settings = {}) {
    const location = new URL('https://www.twitch.tv' + path);
    const network = [];
    const blobReads = [];
    const blobs = new Map();
    const pageMessages = [];
    const workerMessages = [];
    const documentEvents = new Map();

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
        if (media.has(url)) {
            const reply = media.get(url);
            return typeof reply === 'function' ? reply(options) : new Response(reply);
        }
        const reply = settings.respond?.(url, options);
        if (reply) return reply;
        if (isMobileFeedTokenRequest({ url, options })) {
            return new Response(JSON.stringify({
                data: { streamPlaybackAccessToken: { value: 'mobile-feed-token', signature: 'mobile-feed-signature' } }
            }));
        }
        if (isMiniPlayerTokenRequest({ url, options })) {
            return new Response(JSON.stringify({
                data: { streamPlaybackAccessToken: { value: 'mini-token', signature: 'mini-signature' } }
            }));
        }
        if (isAndroidSiteTokenRequest({ url, options })) {
            return new Response(JSON.stringify({
                data: { streamPlaybackAccessToken: { value: 'android-site-token', signature: 'android-site-signature' } }
            }));
        }
        const extraPlayerType = getDashboardOrChannelHomeType({ url, options });
        if (extraPlayerType) {
            return new Response(JSON.stringify({
                data: { streamPlaybackAccessToken: { value: extraPlayerType + '-token', signature: extraPlayerType + '-signature' } }
            }));
        }
        return new Response(JSON.stringify({
            data: { streamPlaybackAccessToken: { value: 'test-stream-token', signature: 'test-signature' } }
        }));
    }

    const browserGlobals = {
        URL: PageUrl,
        Headers, Request, Response, Blob, AbortController, atob,
        crypto: webcrypto,
        fetch,
        console: { log() {}, error() {} },
        ...timers,
        setInterval() {}, clearInterval() {}
    };
    const page = vm.createContext({
        ...browserGlobals,
        Worker: PageWorker,
        XMLHttpRequest: PageRequest,
        location,
        document: {
            location,
            readyState: 'loading',
            addEventListener(type, handler) { documentEvents.set(type, handler); },
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; }
        },
        navigator: { onLine: true },
        localStorage: { getItem(key) { return settings.localStorage?.[key] ?? null; } },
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

    return { page, network, blobReads, pageMessages, workerMessages, documentEvents, startPlayer };
}

test('recovers a stalled ad handoff once and preserves healthy or deliberately paused playback', async t => {
    for (const scenario of ['stalled', 'playing', 'user paused', 'navigated away']) {
        await t.test(scenario, async () => {
            let now = 10000;
            let monitor;
            const browser = startPage('/test_channel', new Map(), {
                Date: class extends Date { static now() { return now; } },
                setTimeout(callback, delay) { if (delay === 600) monitor = callback; },
                clearTimeout() {}
            });
            const videoEvents = new Map();
            const video = {
                paused: false, readyState: 4, ended: false, currentTime: 80,
                addEventListener(type, handler) { videoEvents.set(type, handler); }
            };
            let plays = 0;
            const reloads = [];
            const player = {
                core: { state: {} },
                isPaused: () => video.paused,
                getState: () => 'Playing',
                getBufferDuration: () => 3,
                getHTMLVideoElement: () => video,
                play() { plays++; }
            };
            const playerState = {
                props: { content: { type: 'live' } },
                setInitialPlaybackSettings() {},
                setSrc(options) { reloads.push({ ...options }); }
            };
            const root = { __reactContainer: { child: { stateNode: player, sibling: { stateNode: playerState } } } };
            browser.page.document.querySelector = selector => selector === '#root' ? root : null;
            const { worker } = await browser.startPlayer();
            await worker.receive({ key: 'UpdateAdBlockBanner', hasAds: true, usingOriginalPlaylist: true });
            monitor();
            await worker.receive({ key: 'UpdateAdBlockBanner', hasAds: false, usingOriginalPlaylist: true });
            video.currentTime++;
            now += 600;
            monitor();

            if (scenario === 'user paused') {
                browser.documentEvents.get('click')({ isTrusted: true, target: { closest: () => true } });
            }
            if (scenario === 'navigated away') browser.page.document.location.pathname = '/another_channel';
            if (scenario !== 'playing') {
                video.paused = true;
                video.readyState = 1;
                video.currentTime = 0;
                videoEvents.get('pause')();
            }
            for (let tick = 0; tick < 20; tick++) {
                now += 600;
                if (scenario === 'playing') video.currentTime += 0.6;
                monitor();
            }
            assert.deepEqual(reloads, scenario === 'stalled'
                ? [{ isNewMediaPlayerInstance: false, refreshAccessToken: false }]
                : []);
            assert.equal(plays, scenario === 'stalled' ? 1 : 0);
        });
    }
});

test('keeps the main request signed in and requests other playback tokens with the public client ID', async () => {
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
    assert.equal(network.at(-1).url.headers.get('Authorization'), authorization);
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
    assert.deepEqual(Object.keys(request.options.headers), ['Client-ID']);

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
    assert.deepEqual(Object.keys(network.at(-1).options.headers), ['Client-ID']);
});

test('opens anonymous backup playlists with their own playback session IDs', async () => {
    const browser = startPage('/test_channel', new Map([[playlistUrl, nativeAd], [backupUrl, nativeAd]]));
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl, '?play_session_id=main-session');
    assert.equal(await (await player.fetch(playlistUrl)).text(), nativeAd);
    const backupSessions = browser.network.filter(({ url }) => url.startsWith('https://usher.ttvnw.net/'))
        .map(({ url }) => new URL(url).searchParams.get('play_session_id'));
    assert.ok(backupSessions.length >= 2);
    assert.equal(new Set(backupSessions).size, backupSessions.length);
    for (const session of backupSessions) assert.match(session, /^[a-f0-9]{32}$/);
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

const playlistUrl = 'https://video.example.invalid/native/index.m3u8';
const backupUrl = 'https://video.example.invalid/backup/index.m3u8';
const adMediaUrl = 'https://video.example.invalid/native/ad.ts';
const adPartUrl = 'https://video.example.invalid/native/ad-part.ts';
const nativeAd = [
    '#EXTM3U',
    '#EXT-X-DATERANGE:ID="ad",CLASS="twitch-stitched-ad",START-DATE="2026-12-05T00:00:00Z",DURATION=10,X-TV-TWITCH-AD-ROLL-TYPE="MIDROLL"',
    '#EXTINF:2,live',
    'previous.ts',
    '#EXTINF:4,ad',
    'ad.ts',
    '#EXT-X-PART:DURATION=0.2,URI="ad-part.ts"'
].join('\n');
const announcedAdPlaylist = nativeAd.split('\n').slice(0, 4).join('\n');
const earlyAdPlaylist = nativeAd + '\n#EXTINF:2,live\nnewest.ts';
const cleanNative = '#EXTM3U\n#EXTINF:2,live\ncurrent.ts';
const cleanBackup = '#EXTM3U\n#EXTINF:2,live\nhttps://video.example.invalid/backup/live.ts';
const backupMasterUrl = 'https://usher.ttvnw.net/api/channel/hls/test_channel.m3u8?sig=test-signature&token=test-stream-token';
const mobileFeedMasterUrl = 'https://usher.ttvnw.net/api/channel/hls/test_channel.m3u8?sig=mobile-feed-signature&token=mobile-feed-token&player_type=mobile_feed';
const mobileFeedPlaylistUrl = 'https://video.example.invalid/mobile-feed/index.m3u8';
const cleanMobileFeed = '#EXTM3U\n#EXTINF:2,live\nhttps://video.example.invalid/mobile-feed/live.ts';
const miniMasterUrl = 'https://usher.ttvnw.net/api/channel/hls/test_channel.m3u8?sig=mini-signature&token=mini-token';
const miniPlaylistUrl = 'https://video.example.invalid/mini/index.m3u8';
const cleanMini = '#EXTM3U\n#EXTINF:2,live\nhttps://video.example.invalid/mini/live.ts';

function backupMaster(variantUrl, codec = 'avc1.4d401e', resolution = '640x360') {
    return [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:RESOLUTION=' + resolution + ',FRAME-RATE=30,CODECS="' + codec + '"',
        variantUrl
    ].join('\n');
}

test('uses signed-in CloudFront on any eligible live channel and falls back to native playback', async t => {
    const variants = {
        native: 'https://first.playlist.ttvnw.net/native.m3u8',
        cloud: 'https://second.playlist.ttvnw.net/cloud.m3u8',
        extra: 'https://second.playlist.ttvnw.net/extra.m3u8'
    };
    const cloudMedia = '#EXTM3U\n#EXTINF:2,live\nhttps://edge.j.cloudfront.hls.ttvnw.net/live.mp4';
    const login = 'OAuth abcdef1234567890abcdef123456';
    const addCdn = (master, cdn) => master.replace('#EXTM3U', '#EXTM3U\n#EXT-X-SESSION-DATA:DATA-ID="CLUSTER",VALUE="' + cdn + '"');
    const scenarios = [
        { name: 'selects the desktop route with compatible video only', channel: 'first_channel', attempts: ['web'], selected: true, concurrent: true },
        { name: 'uses Android when desktop is still on Akamai', channel: 'another_channel', webCdn: 'akamai', attempts: ['web', 'android'], selected: true },
        { name: 'keeps Akamai when the alternate token is anonymous', alternateAccount: 0, attempts: ['web', 'android'], masterRequests: 0 },
        { name: 'keeps Akamai when the alternate token belongs to a different account', alternateAccount: 84, attempts: ['web', 'android'], masterRequests: 0 },
        { name: 'keeps Akamai when video codecs differ', codec: 'hvc1.1.6.L93', attempts: ['web', 'android'], mediaRequests: 0 },
        { name: 'keeps Akamai when the segment is on Akamai', cloudMedia: cloudMedia.replace('cloudfront', 'akamai'), attempts: ['web', 'android'] },
        { name: 'keeps Akamai when the media playlist has an ad', cloudMedia: earlyAdPlaylist, attempts: ['web', 'android'] },
        { name: 'keeps Akamai when the alternate media request stalls', stalls: true, attempts: ['web', 'android'] },
        { name: 'leaves existing CloudFront playback alone', nativeCdn: 'cloudfront', attempts: [] },
        { name: 'leaves signed-out viewing alone', nativeAccount: 0, attempts: [] },
        { name: 'honors the CloudFront setting', disabled: true, attempts: [] },
        { name: 'declines authenticated probes for a different channel', path: '/unrelated_channel', attempts: [] }
    ];
    for (const scenario of scenarios) {
        await t.test(scenario.name, async () => {
            const channel = scenario.channel ?? 'test_channel';
            const master = new URL('https://usher.ttvnw.net/api/v2/channel/hls/' + channel + '.m3u8');
            master.searchParams.set('sig', 'native-signature');
            master.searchParams.set('token', JSON.stringify({ user_id: scenario.nativeAccount ?? 73 }));
            master.searchParams.set('play_session_id', 'native-session');
            const native = addCdn(backupMaster(variants.native), scenario.nativeCdn ?? 'akamai');
            const cloud = addCdn(backupMaster(variants.cloud, scenario.codec), 'cloudfront') + '\n' +
                backupMaster(variants.extra, 'hvc1.1.6.L93', '2560x1440').split('\n').slice(1).join('\n');
            const pendingTimers = new Map();
            const timers = scenario.stalls ? {
                setTimeout(callback, delay) {
                    const id = Symbol();
                    pendingTimers.set(id, { callback, delay });
                    return id;
                },
                clearTimeout(id) { pendingTimers.delete(id); }
            } : undefined;
            const browser = startPage(scenario.path ?? '/' + channel, new Map([[master.href, native]]), timers, {
                localStorage: scenario.disabled ? { twitchAdSolutions_preferSignedInCloudFront: 'false' } : {},
                respond(url, options) {
                    if (url === endpoint && options?.body) {
                        const { login, platform, playerType } = JSON.parse(options.body).variables;
                        assert.equal(login, channel);
                        assert.equal(playerType, 'site');
                        return new Response(JSON.stringify({
                            data: { streamPlaybackAccessToken: {
                                value: JSON.stringify({ user_id: scenario.alternateAccount ?? 73 }),
                                signature: platform
                            } }
                        }));
                    }
                    if (typeof url === 'string' && url.startsWith(master.origin + master.pathname + '?')) {
                        const candidate = new URL(url);
                        const route = candidate.searchParams.get('sig');
                        assert.match(candidate.searchParams.get('play_session_id'), /^[a-f0-9]{32}$/);
                        assert.equal(options.credentials, 'omit');
                        assert.equal(options.redirect, 'error');
                        return new Response(route === 'web' && scenario.webCdn === 'akamai' ? native : cloud);
                    }
                    if (url === variants.cloud) {
                        if (scenario.stalls) {
                            return new Promise((resolve, reject) => {
                                options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
                                const timer = [...pendingTimers.values()].at(-1);
                                assert.ok(timer.delay > 0 && timer.delay <= 1700);
                                queueMicrotask(timer.callback);
                            });
                        }
                        return new Response(scenario.cloudMedia ?? cloudMedia);
                    }
                }
            });
            await browser.page.fetch(endpoint, { headers: { Authorization: login, 'Device-ID': 'native-device' } });
            const { player, source } = await browser.startPlayer();
            const reads = scenario.concurrent ? 2 : 1;
            const responses = await Promise.all(Array.from({ length: reads }, async () => {
                return (await player.fetch(master.href)).text();
            }));
            for (const response of responses) {
                if (scenario.selected) {
                    assert.equal(response, cloud.split('\n').slice(0, -2).join('\n'));
                    assert.equal(await (await player.fetch(variants.cloud)).text(), cloudMedia);
                } else {
                    assert.equal(response, native);
                }
            }
            const probes = browser.network.filter(({ url, options }) => url === endpoint && options?.body);
            assert.deepEqual(probes.map(({ options }) => JSON.parse(options.body).variables.platform), scenario.attempts);
            for (const { options } of probes) {
                assert.equal(options.headers.Authorization, login);
                assert.equal(options.redirect, 'error');
                assert.equal(options.credentials, 'omit');
                if (JSON.parse(options.body).variables.platform === 'web') {
                    assert.match(options.headers['X-Device-Id'], /^[a-f0-9]{32}$/);
                } else {
                    assert.equal(options.headers['X-Device-Id'], 'native-device');
                }
            }
            const candidateMasters = browser.network.filter(({ url }) => url.startsWith(master.origin + master.pathname) && url !== master.href);
            assert.equal(candidateMasters.length, scenario.masterRequests ?? scenario.attempts.length);
            if (scenario.mediaRequests !== undefined) {
                assert.equal(browser.network.filter(({ url }) => url === variants.cloud).length, scenario.mediaRequests);
            }
            assert.ok(!source.includes(login));
            assert.ok(!JSON.stringify(browser.pageMessages).includes(login));
        });
    }
});

function isMiniPlayerTokenRequest({ url, options }) {
    return url === endpoint && !!options?.body &&
        JSON.parse(options.body).variables?.playerType === 'picture-by-picture';
}

function isMobileFeedTokenRequest({ url, options }) {
    return url === endpoint && !!options?.body &&
        JSON.parse(options.body).variables?.playerType === 'mobile_feed';
}

function isAndroidSiteTokenRequest({ url, options }) {
    if (url !== endpoint || !options?.body) return false;
    const { playerType, platform } = JSON.parse(options.body).variables ?? {};
    return playerType === 'site' && platform === 'android';
}

function getDashboardOrChannelHomeType({ url, options }) {
    if (url !== endpoint || !options?.body) return null;
    const playerType = JSON.parse(options.body).variables?.playerType;
    return ['dashboard', 'channel_home_live'].includes(playerType) ? playerType : null;
}

test('checks dashboard and channel home before stripping or falling back to the original ad', async t => {
    const dashboardUrl = 'https://video.example.invalid/dashboard/index.m3u8';
    const channelHomeUrl = 'https://video.example.invalid/channel-home/index.m3u8';
    const masterUrl = type => 'https://usher.ttvnw.net/api/channel/hls/test_channel.m3u8?sig=' + type + '-signature&token=' + type + '-token';
    const dashboardLive = '#EXTM3U\n#EXTINF:2,live\nhttps://video.example.invalid/dashboard/live.ts';
    const channelHomeLive = '#EXTM3U\n#EXTINF:2,live\nhttps://video.example.invalid/channel-home/live.ts';
    for (const scenario of [
        { name: 'clean dashboard takes priority', original: announcedAdPlaylist, expected: dashboardLive, active: 'dashboard' },
        { name: 'channel home takes over after a dashboard codec mismatch', original: earlyAdPlaylist,
            dashboardCodec: 'hvc1.1.6.L93.B0', expected: channelHomeLive, active: 'channel_home_live' },
        { name: 'both carry ads at the live edge', original: nativeAd, dashboardHasAds: true, channelHomeHasAds: true, expected: nativeAd, active: null },
        { name: 'both carry ads while the original still has live segments', original: earlyAdPlaylist,
            dashboardHasAds: true, channelHomeHasAds: true, active: null }
    ]) {
        await t.test(scenario.name, async () => {
            const media = new Map([
                [playlistUrl, scenario.original], [backupUrl, nativeAd],
                [mobileFeedMasterUrl, backupMaster(mobileFeedPlaylistUrl)], [mobileFeedPlaylistUrl, nativeAd],
                [miniMasterUrl, backupMaster(miniPlaylistUrl)], [miniPlaylistUrl, nativeAd],
                [masterUrl('dashboard'), backupMaster(dashboardUrl, scenario.dashboardCodec)],
                [dashboardUrl, scenario.dashboardHasAds ? nativeAd : dashboardLive],
                [masterUrl('channel_home_live'), backupMaster(channelHomeUrl)],
                [channelHomeUrl, scenario.channelHomeHasAds ? nativeAd : channelHomeLive]
            ]);
            const browser = startPage('/test_channel', media);
            const { player } = await browser.startPlayer();
            player.registerPlaylist(playlistUrl, backupUrl);

            const served = await (await player.fetch(playlistUrl)).text();
            if (scenario.expected) assert.equal(served, scenario.expected);
            else assert.ok(served.includes('newest.ts'));
            const banner = browser.workerMessages.findLast(message => message.key === 'UpdateAdBlockBanner');
            assert.equal(banner.activeBackupPlayerType ?? null, scenario.active);
            assert.equal(!!banner.usingOriginalPlaylist, scenario.original === nativeAd);
            assert.equal(!!banner.isStrippingAdSegments, !scenario.expected);

            const tried = browser.network.map(getDashboardOrChannelHomeType).filter(Boolean);
            assert.deepEqual(tried, scenario.active === 'dashboard' ? ['dashboard'] : ['dashboard', 'channel_home_live']);
            const miniProbe = browser.network.findIndex(isMiniPlayerTokenRequest);
            const dashboardProbe = browser.network.findIndex(request => getDashboardOrChannelHomeType(request) === 'dashboard');
            assert.ok(miniProbe >= 0 && dashboardProbe > miniProbe);
            assert.equal(browser.network.some(({ url }) => url === dashboardUrl), !scenario.dashboardCodec);
            for (const request of browser.network.filter(getDashboardOrChannelHomeType)) {
                assert.equal(JSON.parse(request.options.body).variables.platform, 'web');
                assert.equal(request.options.redirect, 'error');
                assert.equal(request.options.credentials, 'omit');
            }
        });
    }
});

test('uses the configured method order and retains a working backup', async () => {
    const media = new Map([
        [playlistUrl, nativeAd],
        [mobileFeedMasterUrl, backupMaster(mobileFeedPlaylistUrl)], [mobileFeedPlaylistUrl, cleanMobileFeed],
        [miniMasterUrl, backupMaster(miniPlaylistUrl)], [miniPlaylistUrl, cleanMini]
    ]);
    const browser = startPage('/test_channel', media, undefined, { localStorage: {
        twitchAdSolutions_backupMethods: 'site-PS4,picture-by-picture,unknown,picture-by-picture,mobile_feed-android'
    } });
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl, '', true);
    for (let poll = 0; poll < 2; poll++) {
        assert.equal(await (await player.fetch(playlistUrl)).text(), cleanMini);
    }
    const requests = browser.network.filter(({ url, options }) => url === endpoint && options?.body);
    assert.equal(requests.length, 1);
    assert.ok(isMiniPlayerTokenRequest(requests[0]));
    assert.equal(browser.network.filter(({ url }) => url === miniPlaylistUrl).length, 2);
    assert.equal(browser.network.some(({ url }) => url === mobileFeedPlaylistUrl), false);
});

test('supports a different playlist probe through the same selector', async () => {
    const browser = startPage('/test_channel', new Map([[playlistUrl, nativeAd]]));
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);
    let probed = 0;
    player.BackupMethods = [{
        id: 'test-source', tier: 'preferred', strictCodec: true, timeoutMs: 1000, async probe(method, context) {
            assert.equal(method.id, 'test-source');
            assert.equal(context.currentResolution.Codecs, 'avc1.4d401e');
            probed++;
            return { playlist: cleanBackup };
        }
    }];
    assert.equal(await (await player.fetch(playlistUrl)).text(), cleanBackup);
    assert.equal(probed, 1);
    assert.equal(browser.network.some(({ url }) => url === endpoint), false);
});

test('caps fresh sessions across polls and resets the budget for the next break', async t => {
    for (const limit of [null, '2']) {
        await t.test(limit ? 'configured cap' : 'default cap', async () => {
            const media = new Map([[playlistUrl, announcedAdPlaylist], [backupUrl, nativeAd]]);
            const browser = startPage('/test_channel', media, undefined, { localStorage: {
                twitchAdSolutions_backupSessionLimit: limit
            } });
            const { player } = await browser.startPlayer();
            player.registerPlaylist(playlistUrl, backupUrl, '', true);
            const tokenRequests = () => browser.network.filter(({ url, options }) => url === endpoint && options?.body);
            for (let poll = 0; poll < 2; poll++) await player.fetch(playlistUrl);
            const budget = limit ? Number(limit) : 6;
            assert.equal(tokenRequests().length, budget);
            assert.equal(new Set(tokenRequests().map(({ options }) => options.body)).size, budget);
            media.set(playlistUrl, nativeAd);
            assert.equal(await (await player.fetch(playlistUrl)).text(), nativeAd);
            assert.equal(tokenRequests().length, budget);

            media.set(playlistUrl, cleanNative);
            for (let poll = 0; poll < 3; poll++) await player.fetch(playlistUrl);
            media.set(playlistUrl, nativeAd);
            assert.equal(await (await player.fetch(playlistUrl)).text(), nativeAd);
            assert.equal(tokenRequests().length, 2 * budget);
        });
    }
});

test('rejects a regular backup with a different video codec', async () => {
    const media = new Map([
        [playlistUrl, nativeAd],
        [backupUrl, cleanBackup],
        [backupMasterUrl, backupMaster(backupUrl, 'hvc1.1.6.L93.B0')]
    ]);
    const browser = startPage('/test_channel', media, undefined, { localStorage: {
        twitchAdSolutions_backupMethods: 'site'
    } });
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);
    player.StreamInfosByUrl[playlistUrl].BackupEncodingsM3U8Cache.site = null;
    assert.equal(await (await player.fetch(playlistUrl)).text(), nativeAd);
    assert.equal(browser.network.some(({ url }) => url === backupUrl), false);
});

test('starts a second probe for a slow first method and stops at the first clean result', async () => {
    const timers = new Map();
    const clock = {
        setTimeout(callback, delay) {
            const id = Symbol();
            timers.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) { timers.delete(id); }
    };
    let releaseMobile, releaseMini;
    let mobileStarted, miniStarted;
    const startedMobile = new Promise(resolve => { mobileStarted = resolve; });
    const startedMini = new Promise(resolve => { miniStarted = resolve; });
    const dashboard = 'dashboard';
    const dashboardMaster = 'https://usher.ttvnw.net/api/channel/hls/test_channel.m3u8?sig=dashboard-signature&token=dashboard-token';
    const dashboardVariant = 'https://video.example.invalid/dashboard/index.m3u8';
    const dashboardVideo = '#EXTM3U\n#EXTINF:2,live\nhttps://video.example.invalid/dashboard/live.ts';
    const media = new Map([
        [playlistUrl, nativeAd],
        [mobileFeedMasterUrl, backupMaster(mobileFeedPlaylistUrl)],
        [mobileFeedPlaylistUrl, () => new Promise(resolve => { releaseMobile = resolve; mobileStarted(); })],
        [miniMasterUrl, backupMaster(miniPlaylistUrl)],
        [miniPlaylistUrl, () => new Promise(resolve => { releaseMini = resolve; miniStarted(); })],
        [dashboardMaster, backupMaster(dashboardVariant)], [dashboardVariant, dashboardVideo]
    ]);
    const browser = startPage('/test_channel', media, clock, { localStorage: {
        twitchAdSolutions_backupMethods: 'mobile_feed-android,picture-by-picture,dashboard,channel_home_live'
    } });
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);
    const first = player.fetch(playlistUrl);
    await startedMobile;
    const secondPoll = player.fetch(playlistUrl);
    assert.equal(browser.network.some(isMiniPlayerTokenRequest), false);
    const hedge = [...timers.values()].find(timer => timer.delay === 180);
    assert.ok(hedge);
    hedge.callback();
    await startedMini;
    assert.equal(browser.network.some(getDashboardOrChannelHomeType), false);
    releaseMini(new Response(nativeAd));
    assert.equal(await (await first).text(), dashboardVideo);
    assert.equal(await (await secondPoll).text(), dashboardVideo);
    assert.equal(browser.workerMessages.at(-1).activeBackupPlayerType, dashboard);
    assert.equal(browser.network.filter(isMobileFeedTokenRequest).length, 1);
    assert.equal(browser.network.filter(isMiniPlayerTokenRequest).length, 1);
    assert.deepEqual(browser.network.map(getDashboardOrChannelHomeType).filter(Boolean), [dashboard]);
    releaseMobile(new Response(cleanMobileFeed));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await (await player.fetch(playlistUrl)).text(), dashboardVideo);
    assert.deepEqual(browser.network.map(getDashboardOrChannelHomeType).filter(Boolean), [dashboard]);
});

test('rechecks only existing compatible playlists while the original midroll plays', async t => {
    const mobile = 'mobile_feed-android';
    const mini = 'picture-by-picture';
    const types = [mobile, mini, 'dashboard', 'channel_home_live'];
    const variants = { [mobile]: mobileFeedPlaylistUrl, [mini]: miniPlaylistUrl };
    const masters = { [mobile]: mobileFeedMasterUrl, [mini]: miniMasterUrl };
    const variant = type => variants[type] ?? 'https://video.example.invalid/' + type + '/index.m3u8';
    const master = type => masters[type] ??
        'https://usher.ttvnw.net/api/channel/hls/test_channel.m3u8?sig=' + type + '-signature&token=' + type + '-token';
    const dated = (text, seconds) => text.replace('#EXTINF:', '#EXT-X-PROGRAM-DATE-TIME:2026-12-05T00:00:' + seconds + 'Z\n#EXTINF:');
    const live = '#EXTM3U\n#EXTINF:2,live\nlive.ts\n#EXTINF:2,live\nnext.ts';
    const laterLive = '#EXTM3U\n#EXTINF:2,live\nnext.ts\n#EXTINF:2,live\nafter-next.ts';
    const retainedAds = count => [
        '#EXTM3U',
        '#EXT-X-START:TIME-OFFSET=-8',
        '#EXT-X-MEDIA-SEQUENCE:101',
        '#EXT-X-DISCONTINUITY-SEQUENCE:4',
        '#EXT-X-MAP:URI="ad-init.mp4"',
        '#EXT-X-DATERANGE:ID="ad",CLASS="twitch-stitched-ad",START-DATE="2026-12-05T00:00:06Z",DURATION=6',
        '#EXT-X-DISCONTINUITY',
        '#EXT-X-PROGRAM-DATE-TIME:2026-12-05T00:00:06Z',
        '#EXTINF:6,ad', 'old-ad.ts',
        '#EXT-X-DATERANGE:ID="live",CLASS="twitch-stream-source",START-DATE="2026-12-05T00:00:12Z",STREAM-SOURCE="live"',
        '#EXT-X-MAP:URI="live-init.mp4"',
        '#EXT-X-PROGRAM-DATE-TIME:2026-12-05T00:00:12Z',
        ...Array.from({ length: count }, (_, i) => '#EXTINF:2,live\nlive-' + i + '.mp4'),
        '#EXT-X-TWITCH-PREFETCH:unverified.mp4'
    ].join('\n');
    const ad = dated(nativeAd, '10');
    async function setup({ initialAd = dated(nativeAd, '06'), mobileCodec, available = types } = {}) {
        let now = 100000;
        const media = new Map([[playlistUrl, initialAd], [backupUrl, nativeAd], [backupMasterUrl, backupMaster(backupUrl)]]);
        for (const type of available) {
            media.set(master(type), backupMaster(variant(type), type === mobile ? mobileCodec : undefined));
            media.set(variant(type), initialAd);
        }
        const browser = startPage('/test_channel', media, {
            Date: class extends Date { static now() { return now; } }, setTimeout() {}, clearTimeout() {}
        });
        const { player } = await browser.startPlayer();
        player.registerPlaylist(playlistUrl, backupUrl);
        const poll = async () => (await player.fetch(playlistUrl)).text();
        assert.equal(await poll(), initialAd);
        const initialRequests = browser.network.length;
        return { media, browser, poll, requests: () => browser.network.slice(initialRequests).map(r => r.url),
            tick: () => { now += 2000; }, flush: () => new Promise(resolve => setImmediate(resolve)) };
    }
    for (const recovered of types) {
        await t.test('recovers on ' + recovered + ' and reuses its session on the following poll', async () => {
            const s = await setup();
            s.media.set(playlistUrl, ad);
            // Twitch's native and backup segment boundaries can be fractionally offset.
            s.media.set(variant(recovered), dated(live, '11.543'));
            for (const type of types) {
                assert.equal(await s.poll(), ad);
                await s.flush();
                if (type === recovered) break;
                s.tick();
            }
            assert.equal(await s.poll(), ad);
            s.tick();
            s.media.set(variant(recovered), dated(laterLive, '13.543'));
            assert.equal(await s.poll(), ad);
            await s.flush();
            const served = await s.poll();
            assert.ok(served.includes(new URL('after-next.ts', variant(recovered)).href));
            assert.equal(s.browser.workerMessages.at(-1).activeBackupPlayerType, recovered);
            assert.deepEqual(s.requests().filter(url => url !== playlistUrl),
                [...types.slice(0, types.indexOf(recovered) + 1).map(variant), variant(recovered)]);
            assert.equal(await s.poll(), served);
            assert.ok(s.requests().every(url => url === playlistUrl || types.some(type => url === variant(type))));
        });
    }
    await t.test('switches after two live-only tails even while finished ads stay listed', async () => {
        const s = await setup({ available: [mobile] });
        s.media.set(playlistUrl, ad);
        s.media.set(variant(mobile), retainedAds(2));
        assert.equal(await s.poll(), ad);
        await s.flush();
        assert.equal(await s.poll(), ad);
        s.tick();
        s.media.set(variant(mobile), retainedAds(3));
        assert.equal(await s.poll(), ad);
        await s.flush();
        const served = await s.poll();
        assert.equal(s.browser.workerMessages.at(-1).activeBackupPlayerType, mobile);
        assert.match(served, /#EXT-X-MEDIA-SEQUENCE:102\b/);
        assert.match(served, /#EXT-X-DISCONTINUITY-SEQUENCE:5\b/);
        assert.ok(served.includes(new URL('live-init.mp4', variant(mobile)).href));
        assert.ok(served.includes(new URL('live-2.mp4', variant(mobile)).href));
        assert.doesNotMatch(served, /old-ad\.ts|ad-init\.mp4|unverified\.mp4|stitched-ad|#EXT-X-START:/);
        s.media.set(playlistUrl, dated(nativeAd, '12'));
        s.media.set(variant(mobile), retainedAds(4));
        const refreshed = await s.poll();
        assert.ok(refreshed.includes(new URL('live-3.mp4', variant(mobile)).href));
        assert.doesNotMatch(refreshed, /old-ad\.ts|unverified\.mp4/);
        assert.equal(s.browser.workerMessages.at(-1).activeBackupPlayerType, mobile);
        s.media.set(variant(mobile), retainedAds(4).replace('#EXT-X-MAP:URI="live-init.mp4"',
            '#EXT-X-DATERANGE:ID="new-ad",CLASS="twitch-stitched-ad",START-DATE="2026-12-05T00:00:18Z",DURATION=6\n' +
            '#EXT-X-MAP:URI="live-init.mp4"'));
        assert.equal(await s.poll(), dated(nativeAd, '12'));
        assert.ok(s.browser.workerMessages.at(-1).usingOriginalPlaylist);
    });
    await t.test('rejects stale ads without a verified return to live', async () => {
        for (const alter of [
            value => value.replace(/,STREAM-SOURCE="live"/, ''),
            value => value.replace('DURATION=6', 'PLANNED-DURATION=6'),
            value => value.replace('DURATION=6', 'DURATION=7'),
            value => value.replace('live-1.mp4', 'live-1/adsquared/chunk.mp4'),
            value => value.replace('live-1.mp4', 'live-1.mp4\n#EXT-X-CUE-OUT:30')
        ]) {
            const s = await setup({ available: [mini] });
            s.media.set(playlistUrl, ad);
            for (const count of [2, 3]) {
                s.media.set(variant(mini), alter(retainedAds(count)));
                assert.equal(await s.poll(), ad);
                await s.flush();
                s.tick();
            }
            assert.equal(await s.poll(), ad);
        }
    });
    await t.test('does not switch when the latest segment or its time repeats', async () => {
        for (const second of [dated(live, '13.543'), dated(laterLive, '11.543')]) {
            const s = await setup({ available: [mini] });
            s.media.set(playlistUrl, ad);
            for (const sample of [dated(live, '11.543'), second]) {
                s.media.set(variant(mini), sample);
                assert.equal(await s.poll(), ad);
                await s.flush();
                s.tick();
            }
            assert.equal(await s.poll(), ad);
        }
    });
    await t.test('rejects two advancing samples that do not overlap the native live edge', async () => {
        for (const [first, second] of [['07', '09'], ['24', '26']]) {
            const s = await setup({ initialAd: dated(nativeAd, '00'), available: [mini] });
            s.media.set(playlistUrl, ad);
            for (const sample of [dated(live, first), dated(laterLive, second)]) {
                s.media.set(variant(mini), sample);
                assert.equal(await s.poll(), ad);
                await s.flush();
                s.tick();
            }
            assert.equal(await s.poll(), ad);
            assert.equal(s.browser.workerMessages.at(-1).usingOriginalPlaylist, true);
        }
    });
    await t.test('holds native playback during a slow recheck and discards it when the break ends', async () => {
        const s = await setup();
        let finish;
        s.media.set(playlistUrl, ad);
        s.media.set(variant(mobile), () => new Promise(resolve => { finish = resolve; }));
        assert.equal(await s.poll(), ad);
        s.tick();
        assert.equal(await s.poll(), ad);
        assert.deepEqual(s.requests().filter(url => url !== playlistUrl), [variant(mobile)]);
        s.media.set(playlistUrl, cleanNative);
        for (let i = 0; i < 3; i++) assert.equal(await s.poll(), cleanNative);
        finish(new Response(dated(live, '12')));
        await s.flush();
        assert.equal(await s.poll(), cleanNative);
        assert.ok(!s.browser.workerMessages.at(-1).activeBackupPlayerType);
    });
    await t.test('rejects ads, old, undated, future, ended, and discontinuous windows', async () => {
        const s = await setup();
        s.media.set(playlistUrl, ad);
        const invalid = [dated(earlyAdPlaylist, '12'), dated(live, '08'), live, dated(live, '30'),
            dated(live, '12') + '\n#EXT-X-ENDLIST', dated(live, '12').replace('live.ts\n', 'live.ts\n#EXT-X-DISCONTINUITY\n')];
        for (const item of invalid) {
            for (const type of types) s.media.set(variant(type), item);
            assert.equal(await s.poll(), ad);
            await s.flush();
            s.tick();
        }
        assert.equal(await s.poll(), ad);
    });
    await t.test('does not reprobe mismatched codecs or prerolls', async () => {
        const mismatch = await setup({ mobileCodec: 'hvc1.1.6.L93.B0' });
        await mismatch.poll();
        await mismatch.flush();
        assert.deepEqual(mismatch.requests().filter(url => url !== playlistUrl), [variant(mini)]);
        const preroll = await setup({ initialAd: ad.replace('MIDROLL', 'PREROLL') });
        await preroll.poll();
        assert.deepEqual(preroll.requests(), [playlistUrl]);
    });
    await t.test('drops expired sessions and never hands off an old clean result', async () => {
        const s = await setup({ available: [mobile, mini] });
        s.media.set(playlistUrl, ad);
        s.media.set(variant(mobile), () => new Response(null, { status: 403 }));
        s.media.set(variant(mini), dated(live, '11.543'));
        assert.equal(await s.poll(), ad);
        await s.flush();
        s.tick();
        assert.equal(await s.poll(), ad);
        await s.flush();
        s.tick();
        s.media.set(variant(mini), dated(laterLive, '13.543'));
        assert.equal(await s.poll(), ad);
        await s.flush();
        s.tick();
        s.tick();
        s.media.set(variant(mini), nativeAd);
        assert.equal(await s.poll(), ad);
        await s.flush();
        assert.equal(await s.poll(), ad);
        assert.deepEqual(s.requests().filter(url => url !== playlistUrl),
            [variant(mobile), variant(mini), variant(mini), variant(mini)]);
    });
});

test('tries the Android app feed only for a signed-in midroll and keeps the codec check', async t => {
    const androidMaster = 'https://usher.ttvnw.net/api/channel/hls/test_channel.m3u8?sig=android-site-signature&token=android-site-token';
    const androidVariant = 'https://video.example.invalid/android-app/index.m3u8';
    const androidLive = '#EXTM3U\n#EXTINF:2,live\nhttps://video.example.invalid/android-app/live.ts';
    const signedInHeader = 'OAuth ' + 'x'.repeat(30);
    for (const [scenario, signedIn, preroll, codec, androidHasAds] of [
        ['signed-in midroll', true, false, 'avc1.4d401e', false],
        ['signed-out midroll', false, false, 'avc1.4d401e', false],
        ['signed-in preroll', true, true, 'avc1.4d401e', false],
        ['codec mismatch', true, false, 'hvc1.1.6.L93.B0', false],
        ['Android app feed also has ads', true, false, 'avc1.4d401e', true]
    ]) {
        await t.test(scenario, async () => {
            const ad = preroll ? nativeAd.replace('MIDROLL', 'PREROLL') : nativeAd;
            const browser = startPage('/test_channel', new Map([
                [playlistUrl, ad], [backupUrl, ad],
                [mobileFeedMasterUrl, backupMaster(mobileFeedPlaylistUrl)], [mobileFeedPlaylistUrl, ad],
                [miniMasterUrl, backupMaster(miniPlaylistUrl)], [miniPlaylistUrl, ad],
                [androidMaster, backupMaster(androidVariant, codec)], [androidVariant, androidHasAds ? ad : androidLive]
            ]));
            if (signedIn) {
                await browser.page.fetch(endpoint, {
                    headers: { Authorization: signedInHeader, 'Device-ID': 'test-device',
                        'Client-Integrity': 'test-integrity', 'Client-Session-Id': 'test-session',
                        'Client-Version': 'test-version' }
                });
            }
            const { player } = await browser.startPlayer();
            player.registerPlaylist(playlistUrl, backupUrl);
            const canTry = signedIn && !preroll;
            const canFetchVariant = canTry && codec.startsWith('avc');
            const canPlay = canFetchVariant && !androidHasAds;
            assert.equal(await (await player.fetch(playlistUrl)).text(), canPlay ? androidLive : ad);
            const request = browser.network.find(isAndroidSiteTokenRequest);
            assert.equal(!!request, canTry);
            assert.equal(browser.network.some(({ url }) => url === androidVariant), canFetchVariant);
            if (request) {
                assert.equal(request.options.headers.Authorization, signedInHeader);
                assert.equal(request.options.headers['X-Device-Id'], 'test-device');
                assert.equal(request.options.headers['Client-Integrity'], 'test-integrity');
                assert.equal(request.options.headers['Client-Session-Id'], 'test-session');
                assert.equal(request.options.headers['Client-Version'], 'test-version');
                assert.equal(request.options.credentials, 'omit');
                assert.equal(request.options.redirect, 'error');
                assert.ok(browser.network.indexOf(request) > browser.network.findIndex(isMiniPlayerTokenRequest));
            }
            const ordinaryTokenRequests = browser.network.filter(entry =>
                entry.url === endpoint && entry.options?.body && !isAndroidSiteTokenRequest(entry));
            assert.ok(ordinaryTokenRequests.length > 0);
            for (const ordinary of ordinaryTokenRequests) {
                assert.deepEqual(Object.keys(ordinary.options.headers), ['Client-ID']);
                assert.equal(ordinary.options.credentials, 'omit');
            }
            assert.ok(!JSON.stringify(browser.pageMessages).includes(signedInHeader));
        });
    }
});

test('plays native media when the backup also has ads and checks backups at the next break', async () => {
    const media = new Map([
        [playlistUrl, nativeAd], [backupMasterUrl, backupMaster(backupUrl)], [backupUrl, nativeAd],
        [mobileFeedMasterUrl, backupMaster(mobileFeedPlaylistUrl)], [mobileFeedPlaylistUrl, nativeAd],
        [miniMasterUrl, backupMaster(miniPlaylistUrl)], [miniPlaylistUrl, nativeAd],
        [adMediaUrl, 'original ad media'], [adPartUrl, 'original ad part']
    ]);
    const browser = startPage('/test_channel', media);
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);
    player.AdSegmentCache.set(adMediaUrl, Date.now());
    player.AdSegmentCache.set(adPartUrl, Date.now());

    assert.equal(await (await player.fetch(playlistUrl)).text(), nativeAd);
    assert.equal(await (await player.fetch(adMediaUrl)).text(), 'original ad media');
    assert.equal(await (await player.fetch(adPartUrl)).text(), 'original ad part');
    const banner = browser.workerMessages.findLast(message => message.key === 'UpdateAdBlockBanner');
    assert.equal(banner.usingOriginalPlaylist, true);
    assert.equal(banner.isStrippingAdSegments, false);
    const initialBackupProbes = browser.network.filter(({ url }) => url === backupUrl).length;
    assert.ok(initialBackupProbes > 0);
    assert.equal(browser.network.filter(({ url }) => url === mobileFeedPlaylistUrl).length, 1);
    assert.equal(browser.network.filter(({ url }) => url === miniPlaylistUrl).length, 1);

    // Stick to the original session through the break, even if an ad marker drops early.
    const withoutMarker = nativeAd.split('\n').filter(line => !line.startsWith('#EXT-X-DATERANGE:')).join('\n');
    media.set(playlistUrl, withoutMarker);
    media.set(backupUrl, cleanBackup);
    assert.equal(await (await player.fetch(playlistUrl)).text(), withoutMarker);
    assert.equal(browser.network.filter(({ url }) => url === backupUrl).length, initialBackupProbes);

    media.set(playlistUrl, cleanNative);
    assert.equal(await (await player.fetch(playlistUrl)).text(), cleanNative);
    media.set(playlistUrl, nativeAd);
    assert.equal(await (await player.fetch(playlistUrl)).text(), nativeAd);
    assert.equal(browser.network.filter(({ url }) => url === backupUrl).length, initialBackupProbes);

    media.set(playlistUrl, cleanNative);
    for (let poll = 0; poll < 3; poll++) {
        assert.equal(await (await player.fetch(playlistUrl)).text(), cleanNative);
    }
    const mobileProbesBeforeNextBreak = browser.network.filter(({ url }) => url === mobileFeedPlaylistUrl).length;
    const miniProbesBeforeNextBreak = browser.network.filter(({ url }) => url === miniPlaylistUrl).length;
    media.set(playlistUrl, nativeAd);
    assert.equal(await (await player.fetch(playlistUrl)).text(), cleanBackup);
    assert.equal(browser.network.filter(({ url }) => url === backupUrl).length, initialBackupProbes + 1);
    assert.equal(browser.network.filter(({ url }) => url === mobileFeedPlaylistUrl).length, mobileProbesBeforeNextBreak + 1);
    assert.equal(browser.network.filter(({ url }) => url === miniPlaylistUrl).length, miniProbesBeforeNextBreak + 1);
    assert.equal(browser.workerMessages.some(message => message.key === 'ReloadPlayer'), false);
});

test('tries a regular backup when neither preferred feed is ready', async () => {
    const media = new Map([[playlistUrl, nativeAd], [backupUrl, cleanBackup]]);
    const browser = startPage('/test_channel', media);
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);

    assert.equal(await (await player.fetch(playlistUrl)).text(), cleanBackup);
    const banner = browser.workerMessages.findLast(message => message.key === 'UpdateAdBlockBanner');
    assert.equal(banner.activeBackupPlayerType, 'site');
    assert.equal(banner.usingOriginalPlaylist, false);
    const normalProbe = browser.network.findIndex(({ url }) => url === backupUrl);
    const mobileProbe = browser.network.findIndex(isMobileFeedTokenRequest);
    const miniProbe = browser.network.findIndex(isMiniPlayerTokenRequest);
    assert.ok(mobileProbe >= 0 && mobileProbe < miniProbe && miniProbe < normalProbe);
});

test('uses the codec-compatible Android mobile feed before probing the mini-player', async () => {
    const resolution = '1920x1080';
    const codec = 'avc1.64002a';
    const media = new Map([
        [playlistUrl, announcedAdPlaylist], [backupUrl, cleanBackup],
        [mobileFeedMasterUrl, backupMaster(mobileFeedPlaylistUrl, codec, resolution)],
        [mobileFeedPlaylistUrl, cleanMobileFeed],
        [miniMasterUrl, backupMaster(miniPlaylistUrl)], [miniPlaylistUrl, cleanMini]
    ]);
    const browser = startPage('/test_channel', media);
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);
    const stream = player.StreamInfosByUrl[playlistUrl];
    stream.Urls[playlistUrl] = { Resolution: resolution, FrameRate: 30, Codecs: codec };

    assert.equal(await (await player.fetch(playlistUrl)).text(), cleanMobileFeed);
    const normalProbe = browser.network.findIndex(({ url }) => url === backupUrl);
    const mobileFeedProbe = browser.network.findIndex(isMobileFeedTokenRequest);
    assert.equal(normalProbe, -1);
    assert.ok(mobileFeedProbe >= 0);
    assert.equal(JSON.parse(browser.network[mobileFeedProbe].options.body).variables.platform, 'android');
    assert.equal(browser.network.some(isMiniPlayerTokenRequest), false);
    assert.equal(stream.ActiveBackupPlayerType, 'mobile_feed-android');
    assert.equal(stream.PinnedBackupPlayerType, null);
    assert.equal(browser.workerMessages.some(message => message.isStrippingAdSegments === true), false);

    assert.equal(await (await player.fetch(playlistUrl)).text(), cleanMobileFeed);
    assert.equal(browser.network.filter(isMobileFeedTokenRequest).length, 1);
    assert.equal(browser.network.filter(({ url }) => url === mobileFeedPlaylistUrl).length, 2);
    assert.equal(browser.network.filter(({ url }) => url === backupUrl).length, 0);
});

test('keeps using the clean Android feed when the ad marker disappears before the ad media', async () => {
    const media = new Map([
        [playlistUrl, nativeAd], [backupUrl, nativeAd],
        [mobileFeedMasterUrl, backupMaster(mobileFeedPlaylistUrl)],
        [mobileFeedPlaylistUrl, cleanMobileFeed]
    ]);
    const browser = startPage('/test_channel', media);
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);
    assert.equal(await (await player.fetch(playlistUrl)).text(), cleanMobileFeed);

    const unmarkedAd = nativeAd.split('\n').filter(line => !line.startsWith('#EXT-X-DATERANGE:')).join('\n');
    media.set(playlistUrl, unmarkedAd);
    assert.equal(await (await player.fetch(playlistUrl)).text(), cleanMobileFeed);
    assert.equal(player.StreamInfosByUrl[playlistUrl].IsMidroll, true);
    assert.equal(browser.network.filter(isMobileFeedTokenRequest).length, 1);

    media.set(mobileFeedPlaylistUrl, nativeAd);
    assert.equal(await (await player.fetch(playlistUrl)).text(), unmarkedAd);
    assert.equal(browser.workerMessages.findLast(message => message.key === 'UpdateAdBlockBanner').usingOriginalPlaylist, true);
});

test('skips a codec-incompatible Android mobile feed and keeps the clean mini-player session', async () => {
    const media = new Map([
        [playlistUrl, earlyAdPlaylist], [backupUrl, cleanBackup],
        [mobileFeedMasterUrl, backupMaster(mobileFeedPlaylistUrl, 'hvc1.1.6.L93.B0')],
        [mobileFeedPlaylistUrl, cleanMobileFeed],
        [miniMasterUrl, backupMaster(miniPlaylistUrl)], [miniPlaylistUrl, cleanMini]
    ]);
    const browser = startPage('/test_channel', media);
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);

    assert.equal(await (await player.fetch(playlistUrl)).text(), cleanMini);
    const normalProbe = browser.network.findIndex(({ url }) => url === backupUrl);
    const mobileFeedProbe = browser.network.findIndex(isMobileFeedTokenRequest);
    const miniProbe = browser.network.findIndex(isMiniPlayerTokenRequest);
    assert.equal(normalProbe, -1);
    assert.ok(mobileFeedProbe >= 0 && miniProbe > mobileFeedProbe);
    assert.equal(browser.network.some(({ url }) => url === mobileFeedPlaylistUrl), false);
    assert.equal(browser.network[miniProbe].options.redirect, 'error');
    assert.equal(JSON.parse(browser.network[miniProbe].options.body).variables.platform, 'web');
    assert.equal(player.StreamInfosByUrl[playlistUrl].PinnedBackupPlayerType, null);
    assert.equal(browser.workerMessages.findLast(message => message.key === 'UpdateAdBlockBanner').activeBackupPlayerType, 'picture-by-picture');
    assert.equal(browser.workerMessages.some(message => message.isStrippingAdSegments === true), false);

    assert.equal(await (await player.fetch(playlistUrl)).text(), cleanMini);
    assert.equal(browser.network.filter(isMobileFeedTokenRequest).length, 1);
    assert.equal(browser.network.filter(isMiniPlayerTokenRequest).length, 1);
    assert.equal(browser.network.filter(({ url }) => url === miniPlaylistUrl).length, 2);
    assert.equal(browser.network.filter(({ url }) => url === backupUrl).length, 0);
});

test('strips the early playlist after both preferred feeds return ads', async () => {
    const media = new Map([
        [playlistUrl, earlyAdPlaylist], [backupUrl, nativeAd],
        [mobileFeedMasterUrl, backupMaster(mobileFeedPlaylistUrl)], [mobileFeedPlaylistUrl, nativeAd],
        [miniMasterUrl, backupMaster(miniPlaylistUrl)], [miniPlaylistUrl, nativeAd]
    ]);
    const browser = startPage('/test_channel', media);
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);
    const playlist = await (await player.fetch(playlistUrl)).text();
    assert.ok(playlist.includes('newest.ts'));
    const banner = browser.workerMessages.findLast(message => message.key === 'UpdateAdBlockBanner');
    assert.equal(banner.isStrippingAdSegments, true);
    assert.equal(banner.activeBackupPlayerType, null);
    assert.equal(banner.usingOriginalPlaylist, false);
    const mobileProbe = browser.network.findIndex(({ url }) => url === mobileFeedPlaylistUrl);
    const miniProbe = browser.network.findIndex(({ url }) => url === miniPlaylistUrl);
    assert.ok(mobileProbe >= 0 && miniProbe > mobileProbe);
});

test('plays the original stream when the mini-player uses an incompatible codec', async () => {
    const media = new Map([
        [playlistUrl, nativeAd], [backupUrl, nativeAd],
        [miniMasterUrl, backupMaster(miniPlaylistUrl, 'hvc1.1.6.L93.B0')], [miniPlaylistUrl, cleanMini]
    ]);
    const browser = startPage('/test_channel', media);
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);

    assert.equal(await (await player.fetch(playlistUrl)).text(), nativeAd);
    assert.equal(browser.network.some(({ url }) => url === miniMasterUrl), true);
    assert.equal(browser.network.some(({ url }) => url === miniPlaylistUrl), false);
});

test('moves to the next backup when an extra playlist stalls, then plays the original', async () => {
    const pendingTimers = new Map();
    const timers = {
        setTimeout(callback, delay) {
            const id = Symbol();
            pendingTimers.set(id, { callback, delay });
            return id;
        },
        clearTimeout(id) { pendingTimers.delete(id); }
    };
    let mobileFeedRequested;
    let miniPlayerRequested;
    const mobileFeedStarted = new Promise(resolve => { mobileFeedRequested = resolve; });
    const miniPlayerStarted = new Promise(resolve => { miniPlayerRequested = resolve; });
    const stalledPlaylist = requested => ({ signal }) => {
        requested();
        return new Response(new ReadableStream({
            start(controller) {
                signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
            }
        }));
    };
    const media = new Map([
        [playlistUrl, nativeAd], [backupUrl, nativeAd],
        [mobileFeedMasterUrl, backupMaster(mobileFeedPlaylistUrl)],
        [mobileFeedPlaylistUrl, stalledPlaylist(mobileFeedRequested)],
        [miniMasterUrl, backupMaster(miniPlaylistUrl)],
        [miniPlaylistUrl, stalledPlaylist(miniPlayerRequested)]
    ]);
    const browser = startPage('/test_channel', media, timers);
    const { player } = await browser.startPlayer();
    player.registerPlaylist(playlistUrl, backupUrl);

    const playlist = player.fetch(playlistUrl);
    for (const started of [mobileFeedStarted, miniPlayerStarted]) {
        await started;
        const deadline = [...pendingTimers.values()].at(-1);
        assert.ok(deadline.delay > 0 && deadline.delay <= 3000);
        deadline.callback();
    }
    assert.equal(await (await playlist).text(), nativeAd);
});

test('continues blocking replay ad requests on the known ad hosts', async () => {
    const { page, network } = startPage('/videos/1234');
    await assert.rejects(page.fetch('https://edge.ads.twitch.tv/ad'), { name: 'TypeError' });
    assert.equal(network.length, 0);
    await page.fetch('https://example.invalid/video');
    assert.equal(network.length, 1);
});
