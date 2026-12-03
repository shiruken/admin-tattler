# Privacy Policy

*Last updated: December 2, 2026*

Admin Tattler is a Reddit Devvit app installed by subreddit moderators to monitor and report Reddit Admin actions in their subreddit. Data on Reddit is governed by the [Reddit Privacy Policy](https://www.reddit.com/policies/privacy-policy).

## Data Stored on Reddit (Devvit Redis)

Admin Tattler stores its data in Reddit's per-subreddit Devvit Redis store. Each subreddit installation is isolated. Data is never shared across subreddits or sent to any server controlled by the developer.

| Data | Purpose | Retention |
|---|---|---|
| **Post and comment content** (post titles, bodies, URLs, and comment text) | Include original context in reports if Reddit Admins remove the content (redacted or deleted placeholders are not stored) | 30 days |
| **Prior moderator actions** (action type, moderator username, timestamp) | Note whether actioned content was previously removed or approved by local moderators, and optionally restore moderator removals if Reddit Admins later approve the content | 90 days |
| **Modmail conversation IDs** | Thread follow-up Admin actions on the same post or comment into one Modmail conversation | 30 days |
| **Moderator list cache** (subreddit moderator usernames) | Tell local moderator actions apart from Reddit Admin actions | 24 hours |
| **Action deduplication keys** (action IDs, fingerprints, and temporary self-action markers) | Avoid duplicate notifications for the same event or self-initiated re-removals | Up to 24 hours |
| **Admin removal counts per user** (username, actioned content IDs, timestamps) | Display repeat Admin content removal counts per user in the subreddit | Kept until reversed by Admin approval or the app is uninstalled |

If moderators enable the optional **Add Mod Note** setting, Admin Tattler creates Reddit Mod Notes on actioned users and deletes its own notes if Admins later approve the content. Those notes are stored on Reddit under Reddit's Privacy Policy.

Runtime logs on Reddit's Devvit platform record basic event details (such as content IDs, usernames, and action types) and do not log raw post or comment text.

## Data Sent to Third-Party Services

By default, Admin Tattler only sends reports via Reddit Modmail and does not send data outside Reddit.

If subreddit moderators configure one or more **Slack** (`hooks.slack.com`) or **Discord** (`discord.com`) webhook URLs, Admin Tattler sends notifications directly to those URLs. Webhook messages may include:

* Subreddit name, acting Admin or system name, and action type (including any prior local moderator action)
* Permalink and target URL
* Target username (along with subreddit ban status and repeat Admin removal count, if applicable)
* Post title, post body, or comment text (omitted if moderators enable **Exclude Context from Reports**)

Depending on the destination, the [Slack Privacy Policy](https://slack.com/trust/privacy/privacy-policy) or [Discord Privacy Policy](https://discord.com/privacy) applies to sent messages. Admin Tattler does not sell data, track users across subreddits, or share data with any other third parties.

## Data Deletion

* Cached content, moderator lists, Modmail thread IDs, and deduplication keys expire automatically after the retention periods listed above.
* Uninstalling Admin Tattler from a subreddit stops all collection and lets Reddit clear the installation's Redis data.
* Admin Tattler cannot modify or delete messages once they have been delivered to an external Slack or Discord channel.
* To request deletion of your Reddit account or content, contact Reddit directly under the [Reddit Privacy Policy](https://www.reddit.com/policies/privacy-policy).

## Changes and Contact

This policy may be updated when the app changes. If you have questions or concerns, open an issue on [GitHub](https://github.com/shiruken/admin-tattler/issues).

See also: [Terms of Service](TERMS.md)
