# Twitch VAFT

A Twitch userscript based on [TwitchAdSolutions VAFT 68.5.82](https://github.com/ryanbr/TwitchAdSolutions/blob/e328eb7cfef30d9b0d52dae94fe111f505074f62/vaft/vaft.user.js).

## Install in Tampermonkey

1. Disable any other copy of VAFT and reload any open Twitch tabs to clear its page state.
2. Open [`twitch.user.js`](twitch.user.js) in this repository and copy the full file.
3. In Tampermonkey, create a new script, replace the editor contents, and save.
4. Open or reload a Twitch stream. Repeat steps 2–4 when you choose to install a new revision.

The script runs at document start on HTTPS Twitch pages. It keeps captured Twitch headers in the page script's private state, outside the worker. The worker can request only the fixed playback operation at Twitch's GraphQL endpoint. That request omits browser cookies and rejects redirects. The upstream option to report fake ad completions has been removed.

If the usual backup streams have ads or fail to load, the script gives Twitch's mini-player stream one last try. The extra attempt has a three-second limit and requires an ad-free playlist using the same video codec family. The mini-player stream may be lower resolution. If every attempt fails, the script plays the original Twitch stream for that break. The next break tries the backups again.

## Test

Run `node --test twitch.test.cjs` with Node.js 22 or later. Tests simulate the page and player worker with local data.

The original copyright and MIT license are included in the userscript.
