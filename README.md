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

The search starts with the working backup, when there is one. If the first probe is still pending after 180 ms, a second can start. The first usable result wins. Each method has three seconds, each search has six seconds, and each ad break can open up to six new backup sessions by default. A method can open one new session per break.

To test a different set of methods, set `twitchAdSolutions_backupMethods` in the Twitch console to a comma-separated list of method IDs in the order you want. An empty list disables backup probes. For example:

```js
localStorage.setItem('twitchAdSolutions_backupMethods', 'mobile_feed-android,picture-by-picture,site')
localStorage.setItem('twitchAdSolutions_backupSessionLimit', '3')
```

Reload Twitch to apply these settings. Remove either key to restore its default. The available IDs are `mobile_feed-android`, `picture-by-picture`, `dashboard`, `channel_home_live`, `site-PS4`, `site`, `popout`, `mobile_web`, `embed`, `autoplay`, and signed-in `site-android`.

If every backup has ads at the live edge, the original Twitch stream keeps playing. During a midroll, the script rechecks the Android mobile feed, mini-player, dashboard and channel-home playlists it already opened, one at a time in the background. It switches only after two checks show advancing live video with a matching codec and overlapping stream time. A backup can qualify while it still lists finished ads if Twitch marks the return to live and the script can serve the verified live segments on their own.

## Test

Run `node --test twitch.test.cjs` with Node.js 22 or later. Tests simulate the page and player worker with local data.

The original copyright and MIT license are included in the userscript.

## Publish an update

Increase `@version` in `twitch.user.js` and `twitch.meta.js` together, run the tests, then advance the `release` branch to the tested commit. Tampermonkey checks the version on `release` and downloads the userscript from that same branch.
