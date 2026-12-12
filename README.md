# Twitch VAFT

A Twitch userscript based on [TwitchAdSolutions VAFT 68.5.82](https://github.com/ryanbr/TwitchAdSolutions/blob/e328eb7cfef30d9b0d52dae94fe111f505074f62/vaft/vaft.user.js).

## Install in Tampermonkey

1. Open the [install link](https://raw.githubusercontent.com/0xDEADFEED/twitch/refs/heads/release/twitch.user.js) and confirm the installation in Tampermonkey. This also upgrades the manually installed copy.
2. Make sure this copy is enabled and disable any other VAFT scripts.
3. In Tampermonkey settings, enable **Automatic installation** to install future updates without a prompt.
4. Reload Twitch.

The script runs at document start on HTTPS Twitch pages. The main player keeps its Twitch login. Ad backup token requests use Twitch's public client ID, with the signed-in Android app feed as the sole exception. The script keeps captured Twitch headers in the page script's private state, outside the worker. Alternate token requests use a fixed playback operation at Twitch's GraphQL endpoint, omit browser cookies, and reject redirects. The upstream option to report fake ad completions has been removed.

On any signed-in live channel assigned to Akamai, the player checks for a CloudFront feed for the same account when the stream opens. If the check fails, Twitch's original signed-in feed plays. CloudFront may offer a smaller set of compatible video qualities. To disable this preference, run `localStorage.setItem('twitchAdSolutions_preferSignedInCloudFront', 'false')` in the Twitch console and reload.

When it detects an ad break, the script tries Twitch's Android mobile feed, mini-player, creator dashboard and channel-home feed in that order before it falls back to other streams or stripping. During a midroll, it can also try Twitch's Android app feed when you're signed in. Each of these feeds has a three-second limit and requires an ad-free playlist using the same video codec family. The mini-player stream may be lower resolution.

If every backup has ads at the live edge, the original Twitch stream keeps playing. During a midroll, the script rechecks the Android mobile feed, mini-player, dashboard and channel-home playlists it already opened, one at a time in the background. It can switch back when a feed has fresh, ad-free video that overlaps the current stream time. If none qualifies, Twitch keeps playing normally.

## Test

Run `node --test twitch.test.cjs` with Node.js 22 or later. Tests simulate the page and player worker with local data.

The original copyright and MIT license are included in the userscript.

## Publish an update

Increase `@version` in `twitch.user.js` and `twitch.meta.js` together, run the tests, then advance the `release` branch to the tested commit. Tampermonkey checks the version on `release` and downloads the userscript from that same branch.
