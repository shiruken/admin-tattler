import { TriggerContext } from "@devvit/public-api";
import { CommentSubmit, CommentUpdate, ModAction, PostSubmit, PostUpdate } from '@devvit/protos';
import { CachedModAction, CachedPostData } from "./types.js";
import { getValidatedSettings, parseWebhookURLs } from "./settings.js";
import { isPrereleaseVersion, logger, setDebugEnabled } from "./logger.js";

const CACHE_DURATION = 60*60*24*30; // 30 days
const MOD_ACTION_CACHE_DURATION = 60*60*24*90; // 90 days
const MODERATOR_CACHE_TTL_SECONDS = 60*60*24; // 24 hours (self-heal missed webhooks)
const RECENT_SUBMISSION_RETRY_WINDOW_MS = 60_000; // 60 seconds
const RETRY_DELAY_MS = 1000; // 1 second
const DEDUP_CACHE_TTL_SECONDS = 60*60*24; // 24 hours (1 day)
const DEDUP_COOLDOWN_SECONDS = 60*2; // 2 minutes for shifted-timestamp duplicate triggers
const APP_REREMOVE_MARKER_TTL_SECONDS = 60*2; // 2 minutes for self-initiated re-removal echo guard
const COMMENT_MOD_ACTIONS = new Set(["removecomment", "spamcomment", "approvecomment"]);
const POST_MOD_ACTIONS = new Set(["removelink", "spamlink", "approvelink"]);
const REMOVAL_MOD_ACTIONS = new Set(["removecomment", "spamcomment", "removelink", "spamlink"]);
const REMOVED_BY_REDDIT_REGEX =
  /^\[\s*removed by reddit(?:\s+(?:on account of|in response to)\s+(?:[^[\]\r\n]|\[[^[\]\r\n]*\]\([^)\r\n]*\))+)?\s*\]$/i;
const REDACTED_CONTENT_REGEX = /^\[\s*(?:deleted|removed)\s*\]$/i;
const TRUNCATION_SUFFIX = " [Truncated]";

/**
 * Checks ModAction for Admins
 * @param event A ModAction object
 * @param context A TriggerContext object
 */
export async function checkModAction(event: ModAction, context: TriggerContext) {
  setDebugEnabled(isPrereleaseVersion(context.appVersion));
  const action = event.action;
  if (!action) {
    throw new Error('Missing `action` from ModActionTrigger event');
  }

  const moderator = event.moderator;
  if (!moderator || !moderator.name) {
    logger.action.warn(`Missing or empty moderator in ${action} ModActionTrigger event; skipping`);
    return;
  }
  const moderatorName = moderator.name;
  const modLower = moderatorName.toLowerCase();

  const subreddit = event.subreddit;
  if (!subreddit || !subreddit.name) {
    throw new Error('Missing `subreddit` from ModActionTrigger event');
  }
  const subredditName = subreddit.name;

  // Update cached modlist on modlist change
  let moderators: string[] | undefined;
  let didLiveRefresh = false;
  let fullRefreshFailed = false;
  if (
    action == "acceptmoderatorinvite" || action == "addmoderator" ||
    action == "removemoderator" || action == "reordermoderators"
  ) {
    logger.modlist.info(`Updating cached modlist on ${action} by ${moderatorName}`);
    try {
      moderators = await cacheModerators(context);
      didLiveRefresh = true;
    } catch (e) {
      logger.modlist.error(`Error updating cached modlist on ${action}`, e);
      fullRefreshFailed = true;
    }
  }

  // Ignore actions by AutoModerator and reddit (but record content removals/approvals)
  if (modLower === "automoderator" || modLower === "reddit") {
    await cacheModAction(event, context);
    logger.action.debug(`Ignored ${action} by ${moderatorName}`);
    return;
  }

  // Ignore actions from [deleted] moderators. Should prevent notification 
  // spam when former moderators delete their content or accounts.
  if (modLower === "[deleted]") {
    logger.action.debug(`Ignored ${action} by [deleted] moderator`);
    return;
  }

  // Ignore actions performed by this app itself (e.g. addnote)
  const appSlugLower = (context.appSlug || "admin-tattler").toLowerCase();
  if (modLower === appSlugLower) {
    logger.action.info(`Ignored ${action} by app account u/${moderatorName}`);
    return;
  }

  // Ignore user removing themselves as moderator
  if (action == "removemoderator" && modLower === event.targetUser?.name?.toLowerCase()) {
    logger.action.debug(`Ignored removemoderator by ${moderatorName} on self`);
    return;
  }

  if (!moderators) {
    const cachedResult = await getCachedModerators(context, fullRefreshFailed);
    moderators = cachedResult.moderators;
    if (cachedResult.refreshed) {
      didLiveRefresh = true;
    }
    if (cachedResult.refreshFailed) {
      fullRefreshFailed = true;
    }
  }
  let isMod = moderators.some((m) => m.toLowerCase() === modLower);

  // Check if acting moderator is NOT in modlist (or simulated admin during playtest)
  const isPlaytestDev =
    subredditName === "admin_tattler_dev" && isPrereleaseVersion(context.appVersion);

  if (isMod && !isPlaytestDev) {
    await cacheModAction(event, context);
    logger.action.debug(`Ignored ${action} by local moderator u/${moderatorName}`);
    return;
  }

  // If acting user is not in cached modlist and this is not a known admin/playtest,
  // perform a live refresh of the modlist to prevent false positives for newly added mods
  if (
    !isMod &&
    !didLiveRefresh &&
    !isPlaytestDev &&
    moderatorName != "Anti-Evil Operations" &&
    moderatorName != "Reddit Legal" &&
    moderatorName != "[ Redacted ]"
  ) {
    if (!fullRefreshFailed) {
      logger.action.info(`u/${moderatorName} not found in cached modlist, performing live refresh to verify`);
      try {
        moderators = await cacheModerators(context);
        isMod = moderators.some((m) => m.toLowerCase() === modLower);
        if (isMod) {
          await cacheModAction(event, context);
          logger.action.info(`u/${moderatorName} confirmed as moderator after live refresh; skipping`);
          return;
        }
      } catch (e) {
        logger.action.error("Error performing live modlist refresh", e);
        fullRefreshFailed = true;
      }
    }

    if (fullRefreshFailed) {
      logger.action.info(`Falling back to single-user moderator lookup for u/${moderatorName}`);
      isMod = await isModeratorViaSingleLookup(subredditName, moderatorName, context);
      if (isMod) {
        await cacheModAction(event, context);
        logger.action.info(`u/${moderatorName} confirmed as moderator via single-user lookup; skipping`);
        return;
      }
    }
  }

  if (isPlaytestDev && isMod) {
    logger.action.info(`[Playtest] Simulating Admin action for mod u/${moderatorName}`);
  }

  const settings = await getValidatedSettings(context);
  const webhookURLs = parseWebhookURLs(settings.webhookURL);

  // Ignore self-initiated re-removals if Reddit attributes them to "[ Redacted ]" instead of the app account
  if (settings.protectModRemovals && REMOVAL_MOD_ACTIONS.has(action)) {
    const echoTargetId = getContentTargetId(action, event);
    if (echoTargetId) {
      const markerKey = `app_reremove:${echoTargetId}`;
      try {
        const marker = await context.redis.get(markerKey);
        if (marker) {
          logger.action.info(`Ignored self-initiated re-removal on ${echoTargetId} (attributed to ${moderatorName})`);
          return;
        }
      } catch (e) {
        logger.action.error(`Error checking re-removal marker ${markerKey}`, e);
      }
    }
  }

  // If all reporting routes, mod notes, and removal protection are disabled, skip processing
  if (!settings.sendModmail && webhookURLs.length === 0 && !settings.addModNote && !settings.protectModRemovals) {
    logger.action.info(`Ignored ${action} by ${moderatorName}: all reporting routes, mod notes, and removal protection are disabled`);
    return;
  }

  // Ignore unsticky actions on content that has been deleted
  if (action === "unsticky" && await isUnstickyTargetDeleted(event, context)) {
    const targetId = event.targetComment?.id || event.targetPost?.id || "unknown";
    logger.action.info(`Ignored unsticky on deleted content (${targetId})`);
    return;
  }

  // Deduplicate mod actions to prevent duplicate alerts if Devvit redelivers the event
  const targetIdentifier = event.targetComment?.id || event.targetPost?.id || event.targetUser?.name || "";
  const timestamp = event.actionedAt instanceof Date ? event.actionedAt.getTime() : (event.actionedAt ?? "");
  const dedupId = event.id ? `id:${event.id}` : `${action}:${targetIdentifier}:${timestamp}`;
  const dedupKey = `dedup:action:${dedupId}`;

  try {
    const isNewAction = await context.redis.set(dedupKey, "1", {
      nx: true,
      expiration: new Date(Date.now() + DEDUP_CACHE_TTL_SECONDS * 1000),
    });
    if (!isNewAction) {
      logger.action.info(`Ignored duplicate ${action} action (${dedupKey})`);
      return;
    }
    logger.action.debug(`Stored deduplication key ${dedupKey}`);
  } catch (e) {
    logger.action.error(`Error checking action deduplication for ${dedupKey}`, e);
  }

  // Short cooldown per (action, target) to suppress duplicate Reddit triggers with shifted timestamps
  if (targetIdentifier) {
    const cooldownKey = `dedup:recent:${action}:${targetIdentifier}`;
    const nowMs = Date.now();
    const actionedAtMs = typeof timestamp === "number" ? timestamp : undefined;
    const cooldownPayload = JSON.stringify({
      seenAt: nowMs,
      ...(actionedAtMs !== undefined ? { actionedAt: actionedAtMs } : {}),
    });

    try {
      const isNewCooldown = await context.redis.set(cooldownKey, cooldownPayload, {
        nx: true,
        expiration: new Date(nowMs + DEDUP_COOLDOWN_SECONDS * 1000),
      });
      if (!isNewCooldown) {
        let timingInfo = "";
        try {
          const prevRaw = await context.redis.get(cooldownKey);
          timingInfo = formatCooldownTiming(prevRaw, nowMs, actionedAtMs);
        } catch {
          // Best-effort diagnostic timing only
        }
        logger.action.info(
          `Ignored duplicate ${action} by ${moderatorName} on ${targetIdentifier} (${cooldownKey}${timingInfo})`
        );
        return;
      }
      logger.action.debug(`Stored cooldown deduplication key ${cooldownKey}`);

      const oppositeActions = getOppositeCooldownActions(action);
      if (oppositeActions.length > 0 && typeof context.redis.del === "function") {
        const oppositeKeys = oppositeActions.map(
          (opp) => `dedup:recent:${opp}:${targetIdentifier}`
        );
        try {
          await context.redis.del(...oppositeKeys);
        } catch {
          // Best-effort opposite cooldown cleanup
        }
      }
    } catch (e) {
      logger.action.error(`Error checking cooldown deduplication for ${cooldownKey}`, e);
    }
  }

  logger.action.info(`Detected ${action} by ${moderatorName} (${moderators.length} cached mods)`);

    let targetID: `t1_${string}` | `t3_${string}` | undefined = undefined;
    let permalink = "";
    let createdAt = 0;
    let user = "";
    let is_banned = false;
    let url = "";
    let title = "";
    let body = "";

    let usedCachedTitle = false;
    let usedCachedBody = false;
    let usedCachedURL = false;

    // Posts
    const targetPost = event.targetPost;
    if (targetPost && targetPost.id) {
      targetID = targetPost.id as `t3_${string}`;
      if (targetPost.permalink) {
        permalink = `https://www.reddit.com${targetPost.permalink}`;
      }
      createdAt = targetPost.createdAt;
      if (targetPost.url && !targetPost.url.includes(targetPost.id.slice(3))) {
        url = targetPost.url;
      }
      if (targetPost.selftext) {
        body = targetPost.selftext;
      }
      if (targetPost.title) {
        title = targetPost.title;
      }

      let cachedPost: CachedPostData | undefined;
      if (isRemovedByReddit(title) || isRemovedByReddit(body)) {
        cachedPost = await getCachedPost(targetPost.id, context);
        if (!cachedPost && createdAt && Math.abs(Date.now() - createdAt) < RECENT_SUBMISSION_RETRY_WINDOW_MS) {
          logger.cache.info(`Post ${targetPost.id} was recently created; retrying cache lookup in 1s`);
          await sleep(RETRY_DELAY_MS);
          cachedPost = await getCachedPost(targetPost.id, context);
        }
        if (cachedPost) {
          if (isRemovedByReddit(title) && cachedPost.title && !isRedactedContent(cachedPost.title)) {
            title = cachedPost.title;
            usedCachedTitle = true;
          }
          if (!url && cachedPost.url && !cachedPost.url.includes(targetPost.id.slice(3))) {
            url = cachedPost.url;
            usedCachedURL = true;
          }
          if ((isRemovedByReddit(body) || !body) && cachedPost.body && !isRedactedContent(cachedPost.body)) {
            body = cachedPost.body;
            usedCachedBody = true;
          }
        }
      }

      if (isRemovedByReddit(title)) {
        title = formatRemovedFallback(createdAt, Boolean(cachedPost && isRemovedByReddit(cachedPost.title)));
      } else if (isRemovedByReddit(body)) {
        body = formatRemovedFallback(createdAt, Boolean(cachedPost && isRemovedByReddit(cachedPost.body)));
      }
    }

    // Comments
    const targetComment = event.targetComment;
    if (targetComment && targetComment.id) {
      targetID = targetComment.id as `t1_${string}`;
      if (targetComment.permalink) {
        permalink = `https://www.reddit.com${targetComment.permalink}`;
      }
      createdAt = targetComment.createdAt;
      if (targetComment.body) {
        body = targetComment.body;
        if (isRemovedByReddit(body)) {
          let cachedComment = await getCachedComment(targetComment.id, context);
          if (!cachedComment && createdAt && Math.abs(Date.now() - createdAt) < RECENT_SUBMISSION_RETRY_WINDOW_MS) {
            logger.cache.info(`Comment ${targetComment.id} was recently created; retrying cache lookup in 1s`);
            await sleep(RETRY_DELAY_MS);
            cachedComment = await getCachedComment(targetComment.id, context);
          }
          if (cachedComment && !isRedactedContent(cachedComment)) {
            body = cachedComment;
            usedCachedBody = true;
          } else {
            body = formatRemovedFallback(createdAt, Boolean(cachedComment && isRemovedByReddit(cachedComment)));
          }
        }
      }
    }

    // Target User
    const targetUser = event.targetUser;
    if (targetUser && (targetUser.name || targetUser.id)) {
      user = targetUser.name || "";
      if (user && user.toLowerCase() !== "[deleted]") {
        try {
          const listing = await context.reddit.getBannedUsers({
            subredditName: subredditName,
            username: user,
          });
          is_banned = (await listing.all()).length == 1;
        } catch (e) {
          logger.action.error(`Error checking ban status for u/${user}`, e);
        }
      }
    }

    let modDisplayName = moderatorName;
    let modlogLinkDesc = "View Admin Modlog";
    let modlogLink = `https://www.reddit.com/mod/${subredditName}/log?moderatorNames=a`;
    if (isPlaytestDev && isMod) {
      modDisplayName = "Anti-Evil Operations";
    } else if (moderatorName != "Anti-Evil Operations" && moderatorName != "Reddit Legal" && moderatorName != "[ Redacted ]") {
      modDisplayName = `u/${moderatorName}`;
      modlogLinkDesc = "View Modlog";
      modlogLink = `https://www.reddit.com/mod/${subredditName}/log?moderatorNames=${moderatorName}`;
    }

    if (modDisplayName == "[ Redacted ]") {
      modDisplayName = "Anti-Evil Operations";
    }

    let priorModActionNote = "";
    const contentTargetId = getContentTargetId(action, event);
    const isAdminApproval = action === "approvelink" || action === "approvecomment";
    if (
      contentTargetId &&
      (settings.sendModmail || webhookURLs.length > 0 || (settings.protectModRemovals && isAdminApproval))
    ) {
      const priorModAction = await getCachedModAction(contentTargetId, context);
      const adminActionTime = event.actionedAt instanceof Date ? event.actionedAt.getTime() : undefined;
      if (priorModAction) {
        if (
          priorModAction.timestamp !== undefined &&
          adminActionTime !== undefined &&
          priorModAction.timestamp > adminActionTime
        ) {
          logger.cache.info(`Ignored cached mod action for ${contentTargetId}: occurred after Admin action`);
        } else {
          let reRemoved = false;
          if (
            settings.protectModRemovals &&
            isAdminApproval &&
            REMOVAL_MOD_ACTIONS.has(priorModAction.action) &&
            priorModAction.moderator.toLowerCase() !== "reddit"
          ) {
            const isSpam = priorModAction.action === "spamlink" || priorModAction.action === "spamcomment";
            const markerKey = `app_reremove:${contentTargetId}`;
            try {
              await context.redis.set(markerKey, "1", {
                expiration: new Date(Date.now() + APP_REREMOVE_MARKER_TTL_SECONDS * 1000),
              });
            } catch (e) {
              logger.action.error(`Error setting re-removal marker ${markerKey}`, e);
            }
            try {
              await context.reddit.remove(contentTargetId as `t1_${string}` | `t3_${string}`, isSpam);
              reRemoved = true;
              logger.action.info(
                `Re-removed ${contentTargetId} (previously ${priorModAction.action} by ${priorModAction.moderator})`
              );
            } catch (e) {
              logger.action.error(`Error re-removing ${contentTargetId} after Admin ${action}`, e);
              if (typeof context.redis.del === "function") {
                try {
                  await context.redis.del(markerKey);
                } catch {
                  // Best-effort marker cleanup
                }
              }
            }
          }
          priorModActionNote = ` (${formatPriorModAction(priorModAction)}${reRemoved ? "; re-removed by Admin Tattler" : ""})`;
        }
      }
    }

    let adminRemovalCount = 0;
    if (user && contentTargetId) {
      adminRemovalCount = await updateAdminRemovalCount(
        user,
        action,
        contentTargetId,
        event.actionedAt,
        context
      );
    }

    const userBadges: string[] = [];
    if (is_banned) {
      userBadges.push(`Banned in r/${subredditName}`);
    }
    if (adminRemovalCount >= 2) {
      userBadges.push(`${adminRemovalCount} Admin removals`);
    }
    const isDeletedUser = user.toLowerCase() === "[deleted]";
    const targetUserNote = userBadges.length ? ` (${userBadges.join(", ")})` : "";
    const bodyLabel = `${targetComment?.id ? "Comment" : "Body"}${ usedCachedBody ? " (Cached)" : "" }`;

    // Send Modmail
    if (settings.sendModmail) {
      let msg = `**${modDisplayName}** has performed an action in r/${subredditName}:\n\n` +
                `* **Action:** \`${action}\`${priorModActionNote}` +
                (permalink ? `\n* **Permalink:** ${permalink}` : "") +
                (user ? `\n* **Target User:** ${isDeletedUser ? "[deleted]" : `u/${user}`}${targetUserNote}` : "") +
                (url ? `\n* **URL${ usedCachedURL ? " (Cached)" : "" }:** ${url}` : "");

      if (!settings.excludeContext && title) {
        msg += `\n* **Title${ usedCachedTitle ? " (Cached)" : "" }:** ${title}`;
      }

      if (!settings.excludeContext && body) {
        if (body.startsWith("[ Removed by Reddit ]") || isRedactedContent(body)) {
          msg += `\n* **${bodyLabel}:** ${body}`;
        } else {
          msg += `\n* **${bodyLabel}:**\n${quoteText(truncateText(body, 9000))}`;
        }
      }

      msg += `\n\n[**${modlogLinkDesc}**](${modlogLink})`;
      const modmailFooter = `\n\n` +
             `*Notification generated by [Admin Tattler](https://developers.reddit.com/apps/admin-tattler). ` +
             `Configure settings [here](https://developers.reddit.com/r/${subredditName}/apps/admin-tattler).*`;
      const rawSubredditId = subreddit.id || context.subredditId || "";
      const subredditId = (rawSubredditId.startsWith("t5_") ? rawSubredditId : `t5_${rawSubredditId}`) as `t5_${string}`;
      const subjectPrefix = settings.modmailNotification ? "[Notification] " : "";
      let conversationId: string | undefined;

      // Reply to existing Modmail conversation if Admins previously actioned this post or comment
      if (targetID) {
        const existingConversationId = await getCachedModmailId(targetID, context);
        if (existingConversationId) {
          try {
            await context.reddit.modMail.reply({
              conversationId: existingConversationId,
              body: msg,
              isInternal: true,
            });
            conversationId = existingConversationId;
            logger.notify.info(`Replied to modmail conversation ${existingConversationId} about ${action} by ${moderatorName}`);
          } catch (e) {
            logger.notify.warn(`Error replying to modmail conversation ${existingConversationId}; creating new conversation`, e);
          }
        }
      }

      if (!conversationId) {
        conversationId = await context.reddit.modMail
          .createModInboxConversation({
            subredditId,
            subject: `${subjectPrefix}Admin Action Detected: ${action}`,
            bodyMarkdown: msg + modmailFooter,
          })
          .then((id) => {
            logger.notify.info(`Sent modmail about ${action} by ${moderatorName}`);
            return id;
          })
          .catch((e) => {
            logger.notify.error(`Error sending modmail about ${action} by ${moderatorName}`, e);
            return undefined;
          });
      }

      if (conversationId && targetID) {
        await cacheModmailId(targetID, conversationId, context);
      }

      if (settings.archiveModmail && conversationId) {
        await context.reddit.modMail
          .archiveConversation(conversationId)
          .then(() => logger.notify.info(`Archived modmail conversation ${conversationId}`))
          .catch((e) => logger.notify.error(`Error archiving modmail conversation ${conversationId}`, e));
      }
    }

    // Send to Slack
    const slackURLs = webhookURLs.filter((u) => u.startsWith("https://hooks.slack.com/"));
    if (slackURLs.length > 0) {
      const slackRawText =
        `*Action:* \`${action}\`${priorModActionNote}` +
        (permalink ? `\n*Permalink:* ${permalink}` : "") +
        (user ? `\n*Target User:* ${isDeletedUser ? "[deleted]" : `<https://www.reddit.com/user/${user}|u/${user}>`}${targetUserNote}` : "") +
        (url ? `\n*URL${ usedCachedURL ? " (Cached)" : "" }:* ${url}` : "") +
        (!settings.excludeContext && title ? `\n*Title${ usedCachedTitle ? " (Cached)" : "" }:* ${title}` : "") +
        (!settings.excludeContext && body ? `\n*${bodyLabel}:* ${body}` : "");
      const slackContextText = truncateText(slackRawText, 3000);

      const slackPayload = {
        text: `${modDisplayName} has performed an action in r/${subredditName}`,
        blocks: [
          {
            type: "section",
            text: {
              type: "mrkdwn",
              text: `*${modDisplayName}* has performed an action in r/${subredditName}`
            }
          }
        ],
        attachments: [
          {
            color: "#FF4500", // OrangeRed
            blocks: [
              {
                type: "context",
                elements: [
                  {
                    type: "mrkdwn",
                    text: slackContextText
                  }
                ]
              },
              {
                type: "actions",
                elements: [
                  {
                    type: "button",
                    text: {
                      type: "plain_text",
                      text: modlogLinkDesc
                    },
                    url: modlogLink
                  }
                ]
              },
            ]
          }
        ]
      };
      const slackBody = JSON.stringify(slackPayload);
      for (const slackURL of slackURLs) {
        await fetch(slackURL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: slackBody,
        })
          .then((res) => {
            if (!res.ok) {
              throw new Error(`HTTP ${res.status} ${res.statusText}`);
            }
            logger.notify.info(`Sent Slack message about ${action} by ${moderatorName}`);
          })
          .catch((e) => logger.notify.error(`Error sending Slack message about ${action} by ${moderatorName}`, e));
      }
    }

    // Send to Discord
    const discordURLs = webhookURLs.filter((u) => u.startsWith("https://discord.com/api/webhooks/"));
    if (discordURLs.length > 0) {
      const discordPayload = {
        username: "Admin Tattler",
        avatar_url: "https://raw.githubusercontent.com/shiruken/admin-tattler/main/assets/icon.png",
        content: `**${modDisplayName}** has performed an action in r/${subredditName}`,
        allowed_mentions: { parse: [] },
        embeds: [
          {
            color: 16729344, // #FF4500 (OrangeRed)
            fields: [
              {
                name: "Action",
                value: `\`${action}\`${priorModActionNote}`
              }
            ]
          }
        ]
      };

      if (permalink) {
        discordPayload.embeds[0].fields.push({
          name: "Permalink",
          value: permalink
        });
      }

      if (user) {
        discordPayload.embeds[0].fields.push({
          name: "Target User",
          value: `${isDeletedUser ? "[deleted]" : `[u/${user}](https://www.reddit.com/user/${user})`}${targetUserNote}`
        });
      }

      if (url) {
        discordPayload.embeds[0].fields.push({
          name: (usedCachedURL ? "URL (Cached)" : "URL"),
          value: url.slice(0, 1024)
        });
      }

      if (!settings.excludeContext && title) {
        discordPayload.embeds[0].fields.push({
          name: (usedCachedTitle ? "Title (Cached)" : "Title"),
          value: title
        });
      }

      if (!settings.excludeContext && body) {
        discordPayload.embeds[0].fields.push({
          name: bodyLabel,
          value: truncateText(body, 1024)
        });
      }

      discordPayload.embeds[0].fields.push({
        name: "Modlog",
        value: `[${modlogLinkDesc}](${modlogLink})`
      });

      const discordBody = JSON.stringify(discordPayload);
      for (const discordURL of discordURLs) {
        await fetch(discordURL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: discordBody,
        })
          .then((res) => {
            if (!res.ok) {
              throw new Error(`HTTP ${res.status} ${res.statusText}`);
            }
            logger.notify.info(`Sent Discord message about ${action} by ${moderatorName}`);
          })
          .catch((e) => logger.notify.error(`Error sending Discord message about ${action} by ${moderatorName}`, e));
      }
    }

    // Add Mod Note for content removals and approvals
    if (settings.addModNote && user && user.toLowerCase() != "automoderator" && !isDeletedUser && targetID) {
      if (
        action == "removelink" || action == "spamlink" ||
        action == "removecomment" || action == "spamcomment"
      ) {
        await context.reddit
          .addModNote({
            subreddit: subredditName,
            user: user,
            redditId: targetID,
            label: "ABUSE_WARNING",
            note: (modDisplayName.startsWith("u/") ? "Admin" : modDisplayName) + " Removal",
          })
          .then(() => logger.notify.info(`Added mod note to ${targetID}`))
          .catch((e) => logger.notify.error(`Error adding mod note to ${targetID}`, e));
      } else if (action == "approvelink" || action == "approvecomment") {
        await context.reddit
          .addModNote({
            subreddit: subredditName,
            user: user,
            redditId: targetID,
            note: "Approved by " + (modDisplayName.startsWith("u/") ? "Reddit Admin" : modDisplayName),
          })
          .then(() => logger.notify.info(`Added approval mod note to ${targetID}`))
          .catch((e) => logger.notify.error(`Error adding approval mod note to ${targetID}`, e));
      }
    }

    await logAdminModLogDetails(
      subredditName,
      action,
      event.id,
      contentTargetId,
      user,
      moderators,
      context
    );
}

/**
 * Cache post text
 * @param event A PostSubmit or PostUpdate object
 * @param context A TriggerContext object
 */
export async function cachePost(
  event: (PostSubmit | PostUpdate) & { type?: "PostSubmit" | "PostUpdate" },
  context: TriggerContext
) {
  setDebugEnabled(isPrereleaseVersion(context.appVersion));
  const post = event.post;
  if (post && post.title) {
    const eventType = event.type ?? ("previousBody" in event ? "PostUpdate" : "PostSubmit");
    let title = post.title;
    let body = post.selftext;
    let url = post.url;

    // Work around Reddit trigger quirk where payloads arrive as "[Removed by Reddit]" even when live content is intact
    let liveFetchFailed = false;
    if (!post.deleted && (isRemovedByReddit(title) || isRemovedByReddit(body))) {
      try {
        const livePost = await context.reddit.getPostById(post.id);
        if (isRemovedByReddit(title) && livePost.title && !isRedactedContent(livePost.title)) {
          title = livePost.title;
        }
        if (isRemovedByReddit(body) && livePost.body !== undefined && !isRedactedContent(livePost.body)) {
          body = livePost.body;
        }
        if (!url && livePost.url) {
          url = livePost.url;
        }
        if (!isRedactedContent(title) && !isRedactedContent(body)) {
          logger.cache.info(`[${eventType}] Recovered live post data for ${post.id} from redacted trigger payload`);
        }
      } catch (e) {
        liveFetchFailed = true;
        logger.cache.warn(`[${eventType}] Error fetching live post ${post.id} after redacted trigger payload`, e);
      }
    }

    const hasRemovedByReddit = isRemovedByReddit(title) || isRemovedByReddit(body);
    const hasDeletedOrRemoved =
      Boolean(post.deleted) ||
      (Boolean(title) && REDACTED_CONTENT_REGEX.test(title.trim())) ||
      (Boolean(body) && REDACTED_CONTENT_REGEX.test(body.trim()));
    if (eventType === "PostSubmit" && hasRemovedByReddit && !hasDeletedOrRemoved && !liveFetchFailed) {
      const data: CachedPostData = {
        title,
        body,
        url
      };
      const reason = describeSkipReason(post.deleted, { title, body });
      await context.redis
        .set(post.id, JSON.stringify(data), {
          nx: true,
          expiration: new Date(Date.now() + CACHE_DURATION * 1000),
        })
        .then(() => logger.cache.info(`[${eventType}] Cached redacted placeholder for ${post.id}: ${reason}`))
        .catch((e) => logger.cache.error(`[${eventType}] Error writing ${post.id} to Redis`, e));
      return;
    }

    if (post.deleted || isRedactedContent(title) || isRedactedContent(body)) {
      const reason = describeSkipReason(post.deleted, { title, body });
      if (post.deleted) {
        logger.cache.debug(`[${eventType}] Skipped caching ${post.id}: ${reason}`);
      } else {
        logger.cache.info(`[${eventType}] Skipped caching ${post.id}: ${reason}`);
      }
      return;
    }

    const data: CachedPostData = {
      title,
      body,
      url
    };
    await context.redis
      .set(post.id, JSON.stringify(data), {
        expiration: new Date(Date.now() + CACHE_DURATION * 1000),
      })
      .then(() => logger.cache.debug(`[${eventType}] Wrote ${post.id} to Redis`))
      .catch((e) => logger.cache.error(`[${eventType}] Error writing ${post.id} to Redis`, e));
  }
}

/**
 * Get cached post text
 * @param post_id A post fullname (including t3_ prefix)
 * @param context A TriggerContext object
 * @returns A Promise that resolves to a {@link CachedPostData} object containing the cached post text
 */
async function getCachedPost(post_id: string, context: TriggerContext): Promise<CachedPostData | undefined> {
  let value: string | undefined;
  try {
    value = await context.redis.get(post_id);
  } catch (e) {
    logger.cache.error(`Error fetching cached post data for ${post_id}`, e);
    return undefined;
  }
  let cachedPost: CachedPostData | undefined = undefined;
  if (value) {
    try {
      cachedPost = JSON.parse(value);
      if (cachedPost && (isRemovedByReddit(cachedPost.title) || isRemovedByReddit(cachedPost.body))) {
        logger.cache.info(`Cached post ${post_id} was redacted before caching`);
      } else {
        logger.cache.info(`Retrieved cached post data for ${post_id}`);
      }
    } catch (e) {
      logger.cache.error(`Error parsing JSON for ${post_id}`, e);
    }
  } else {
    logger.cache.info(`No cached post data found for ${post_id}`);
  }
  return cachedPost;
}

/**
 * Cache comment text
 * @param event A CommentSubmit or CommentUpdate object
 * @param context A TriggerContext object
 */
export async function cacheComment(
  event: (CommentSubmit | CommentUpdate) & { type?: "CommentSubmit" | "CommentUpdate" },
  context: TriggerContext
) {
  setDebugEnabled(isPrereleaseVersion(context.appVersion));
  const comment = event.comment;
  if (comment && comment.body) {
    const eventType = event.type ?? ("previousBody" in event ? "CommentUpdate" : "CommentSubmit");
    let body = comment.body;

    // Work around Reddit trigger quirk where payloads arrive as "[Removed by Reddit]" even when live content is intact
    let liveFetchFailed = false;
    if (!comment.deleted && isRemovedByReddit(body)) {
      try {
        const liveComment = await context.reddit.getCommentById(comment.id);
        if (liveComment.body && !isRedactedContent(liveComment.body)) {
          body = liveComment.body;
          logger.cache.info(`[${eventType}] Recovered live comment text for ${comment.id} from redacted trigger payload`);
        }
      } catch (e) {
        liveFetchFailed = true;
        logger.cache.warn(`[${eventType}] Error fetching live comment ${comment.id} after redacted trigger payload`, e);
      }
    }

    if (eventType === "CommentSubmit" && !comment.deleted && isRemovedByReddit(body) && !liveFetchFailed) {
      const reason = describeSkipReason(comment.deleted, { body });
      await context.redis
        .set(comment.id, body, {
          nx: true,
          expiration: new Date(Date.now() + CACHE_DURATION * 1000),
        })
        .then(() => logger.cache.info(`[${eventType}] Cached redacted placeholder for ${comment.id}: ${reason}`))
        .catch((e) => logger.cache.error(`[${eventType}] Error writing ${comment.id} to Redis`, e));
      return;
    }

    if (comment.deleted || isRedactedContent(body)) {
      const reason = describeSkipReason(comment.deleted, { body });
      if (comment.deleted) {
        logger.cache.debug(`[${eventType}] Skipped caching ${comment.id}: ${reason}`);
      } else {
        logger.cache.info(`[${eventType}] Skipped caching ${comment.id}: ${reason}`);
      }
      return;
    }

    await context.redis
      .set(comment.id, body, {
        expiration: new Date(Date.now() + CACHE_DURATION * 1000),
      })
      .then(() => logger.cache.debug(`[${eventType}] Wrote ${comment.id} to Redis`))
      .catch((e) => logger.cache.error(`[${eventType}] Error writing ${comment.id} to Redis`, e));
  }
}

/**
 * Get cached comment text
 * @param comment_id A comment fullname (including t1_ prefix)
 * @param context A TriggerContext object
 * @returns A Promise that resolves to the cached comment text
 */
async function getCachedComment(comment_id: string, context: TriggerContext): Promise<string | undefined> {
  let cachedComment: string | undefined;
  try {
    cachedComment = await context.redis.get(comment_id);
  } catch (e) {
    logger.cache.error(`Error fetching cached comment data for ${comment_id}`, e);
    return undefined;
  }
  if (cachedComment) {
    if (isRemovedByReddit(cachedComment)) {
      logger.cache.info(`Cached comment ${comment_id} was redacted before caching`);
    } else {
      logger.cache.info(`Retrieved cached comment data for ${comment_id}`);
    }
  } else {
    logger.cache.info(`No cached comment data found for ${comment_id}`);
  }
  return cachedComment;
}

/**
 * Cache subreddit modlist in Redis with a 24-hour expiration TTL
 * @param context A TriggerContext object
 * @returns A Promise that resolves to the array of moderator usernames
 */
export async function cacheModerators(context: TriggerContext): Promise<string[]> {
  const startTime = Date.now();
  const subreddit = await context.reddit.getCurrentSubreddit();
  const moderators: string[] = [];
  try {
    for await(const moderator of subreddit.getModerators({ pageSize: 500 })) {
      moderators.push(moderator.username);
    }
  } catch (err) {
    const elapsedMs = Date.now() - startTime;
    throw new Error(
      `Error fetching modlist for r/${subreddit.name} after ${elapsedMs}ms (${moderators.length} fetched): ${err}`
    );
  }

  if (!moderators.length) {
    throw new Error(`Fetched modlist for r/${subreddit.name} is empty, skipping cache update`);
  }

  // Write string representation of array to Redis with 24-hour TTL
  try {
    await context.redis.set("mods", moderators.toString(), {
      expiration: new Date(Date.now() + MODERATOR_CACHE_TTL_SECONDS * 1000),
    });
    const elapsedMs = Date.now() - startTime;
    logger.modlist.info(
      `Wrote ${moderators.length} moderators to Redis in ${elapsedMs}ms with ${MODERATOR_CACHE_TTL_SECONDS}s TTL`
    );
  } catch (e) {
    logger.modlist.error('Error writing moderators to Redis', e);
  }

  return moderators;
}

type CachedModeratorsResult = {
  moderators: string[];
  refreshed: boolean;
  refreshFailed: boolean;
};

/**
 * Get cached subreddit modlist, automatically refreshing if expired or missing
 * @param context A TriggerContext object
 * @param skipRefresh If true, do not attempt a full refresh when cache is empty (e.g. already failed on this event)
 * @returns A promise that resolves to cached moderators and refresh status
 */
async function getCachedModerators(
  context: TriggerContext,
  skipRefresh = false
): Promise<CachedModeratorsResult> {
  let cached: string | undefined;
  try {
    cached = await context.redis.get("mods");
  } catch (e) {
    logger.modlist.error("Error fetching cached modlist from Redis", e);
  }
  if (cached) {
    const moderators = cached.split(","); // Parse string representation of array
    logger.modlist.debug(`Retrieved ${moderators.length} cached moderators`);
    return { moderators, refreshed: false, refreshFailed: false };
  }

  if (skipRefresh) {
    return { moderators: [], refreshed: false, refreshFailed: true };
  }

  logger.modlist.info("Cached modlist is empty or expired, refreshing...");
  try {
    const moderators = await cacheModerators(context);
    return { moderators, refreshed: true, refreshFailed: false };
  } catch (e) {
    logger.modlist.error("Error refreshing empty or expired modlist cache", e);
    return { moderators: [], refreshed: false, refreshFailed: true };
  }
}

/**
 * Check whether a single user is a moderator of the subreddit via a targeted API lookup (O(1)).
 * Used as a read-only fallback when a full modlist refresh fails.
 * @param subredditName The subreddit name (without r/ prefix)
 * @param username The username to verify
 * @param context A TriggerContext object
 * @returns True if the user is confirmed as a moderator, false otherwise
 */
async function isModeratorViaSingleLookup(
  subredditName: string,
  username: string,
  context: TriggerContext
): Promise<boolean> {
  try {
    const matches = await context.reddit
      .getModerators({ subredditName, username })
      .all();
    return matches.some((m) => m.username.toLowerCase() === username.toLowerCase());
  } catch (e) {
    logger.action.error(`Error verifying moderator status for u/${username} via single-user lookup`, e);
    return false;
  }
}

/**
 * Check whether the target post or comment of an `unsticky` action has been deleted
 * @param event A ModAction object
 * @param context A TriggerContext object
 * @returns True if the target content is deleted
 */
async function isUnstickyTargetDeleted(event: ModAction, context: TriggerContext): Promise<boolean> {
  if (
    event.targetComment?.deleted ||
    event.targetPost?.deleted ||
    event.targetComment?.body === "[deleted]" ||
    event.targetPost?.selftext === "[deleted]" ||
    event.targetPost?.title === "[deleted]" ||
    event.targetUser?.name === "[deleted]"
  ) {
    return true;
  }

  if (event.targetComment?.id) {
    try {
      const comment = await context.reddit.getCommentById(event.targetComment.id);
      return comment.authorName === "[deleted]" || comment.body === "[deleted]";
    } catch (e) {
      if (e instanceof Error && (e.message === "not found" || e.message.includes("404"))) {
        return true;
      }
      logger.action.error(`Error checking deletion status for ${event.targetComment.id}`, e);
      return false;
    }
  }

  if (event.targetPost?.id) {
    try {
      const post = await context.reddit.getPostById(event.targetPost.id);
      return (
        post.authorName === "[deleted]" ||
        post.body === "[deleted]" ||
        post.title === "[deleted]"
      );
    } catch (e) {
      if (e instanceof Error && (e.message.startsWith("no post ") || e.message.includes("404"))) {
        return true;
      }
      logger.action.error(`Error checking deletion status for ${event.targetPost.id}`, e);
      return false;
    }
  }

  return false;
}

/**
 * Format string as quoted text in Reddit Markdown indented under a list item
 * @param text A string to format as quoted text
 * @returns A string containing quoted text
 */
function quoteText(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => (line.length ? `  > ${line}` : "  >"))
    .join("\n");
}

/**
 * Truncate text to fit within maxLength, appending an explicit truncation notice when shortened
 * @param text The string to truncate
 * @param maxLength Maximum allowed string length
 * @returns Original string if within limit, or truncated string ending with " [Truncated]"
 */
function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  return text.slice(0, maxLength - TRUNCATION_SUFFIX.length).trimEnd() + TRUNCATION_SUFFIX;
}

/**
 * Pause execution for specified milliseconds
 * @param ms Milliseconds to sleep
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Update and return a user's all-time Admin content removal count in Redis.
 * Adds targetId on content removals and removes targetId on content approvals (reversals).
 * @param user Target username
 * @param action Content removal or approval ModAction string
 * @param targetId Target post (t3_) or comment (t1_) fullname
 * @param actionedAt Optional event timestamp
 * @param context A TriggerContext object
 * @returns Total all-time Admin removal count for the user, or 0 on error/ignored user
 */
async function updateAdminRemovalCount(
  user: string,
  action: string,
  targetId: string,
  actionedAt: Date | undefined,
  context: TriggerContext
): Promise<number> {
  const userLower = user.toLowerCase();
  if (userLower === "automoderator" || userLower === "[deleted]") {
    return 0;
  }

  const key = `admin_removals:${userLower}`;
  const score = actionedAt instanceof Date ? actionedAt.getTime() : Date.now();

  try {
    if (REMOVAL_MOD_ACTIONS.has(action)) {
      await context.redis.zAdd(key, { member: targetId, score });
      logger.cache.info(`Recorded Admin removal ${targetId} in ${key}`);
    } else {
      const removed = await context.redis.zRem(key, [targetId]);
      if (removed > 0) {
        logger.cache.info(`Removed reversed Admin removal ${targetId} from ${key}`);
      }
    }
    return await context.redis.zCard(key);
  } catch (e) {
    logger.cache.error(`Error updating Admin removal count for ${key}`, e);
    return 0;
  }
}

/**
 * Cache a Modmail conversation ID for an actioned post or comment so follow-up Admin actions can reply to it
 * @param targetId A post (t3_) or comment (t1_) fullname
 * @param conversationId The Modmail conversation ID
 * @param context A TriggerContext object
 */
async function cacheModmailId(
  targetId: string,
  conversationId: string,
  context: TriggerContext
): Promise<void> {
  const key = `modmail:${targetId}`;
  try {
    await context.redis.set(key, conversationId, {
      expiration: new Date(Date.now() + CACHE_DURATION * 1000),
    });
    logger.cache.debug(`Wrote ${key} (${conversationId}) to Redis`);
  } catch (e) {
    logger.cache.error(`Error writing ${key} to Redis`, e);
  }
}

/**
 * Retrieve cached Modmail conversation ID for a post or comment
 * @param targetId A post (t3_) or comment (t1_) fullname
 * @param context A TriggerContext object
 * @returns A Promise resolving to the cached Modmail conversation ID, or undefined
 */
async function getCachedModmailId(
  targetId: string,
  context: TriggerContext
): Promise<string | undefined> {
  const key = `modmail:${targetId}`;
  try {
    const conversationId = await context.redis.get(key);
    if (conversationId) {
      logger.cache.info(`Retrieved cached modmail conversation ${conversationId} for ${targetId}`);
      return conversationId;
    }
  } catch (e) {
    logger.cache.error(`Error fetching cached modmail conversation for ${targetId}`, e);
  }
  return undefined;
}

/**
 * Extract the target content ID matching a content removal/approval ModAction
 * @param action The ModAction action string
 * @param event A ModAction object
 * @returns Comment ID (for *comment actions) or Post ID (for *link actions), or undefined
 */
function getContentTargetId(action: string, event: ModAction): string | undefined {
  if (COMMENT_MOD_ACTIONS.has(action)) {
    return event.targetComment?.id || undefined;
  }
  if (POST_MOD_ACTIONS.has(action)) {
    return event.targetPost?.id || undefined;
  }
  return undefined;
}

/**
 * Cache a local moderator, AutoModerator, or reddit content removal/approval action in Redis
 * @param event A ModAction object
 * @param context A TriggerContext object
 */
async function cacheModAction(event: ModAction, context: TriggerContext): Promise<void> {
  const action = event.action;
  const moderator = event.moderator?.name;
  const targetId = action ? getContentTargetId(action, event) : undefined;
  if (!action || !moderator || !targetId) {
    return;
  }

  const key = `modaction:${targetId}`;
  const timestamp = event.actionedAt instanceof Date ? event.actionedAt.getTime() : undefined;
  const value: CachedModAction =
    timestamp !== undefined ? { action, moderator, timestamp } : { action, moderator };
  const isRedditSystem = moderator.toLowerCase() === "reddit";
  try {
    const written = await context.redis.set(key, JSON.stringify(value), {
      ...(isRedditSystem ? { nx: true } : {}),
      expiration: new Date(Date.now() + MOD_ACTION_CACHE_DURATION * 1000),
    });
    if (isRedditSystem && !written) {
      logger.cache.debug(`Skipped overwriting ${key} with ${action} by ${moderator}`);
      return;
    }
    logger.cache.debug(`Wrote ${key} (${action} by ${moderator}) to Redis`);
  } catch (e) {
    logger.cache.error(`Error writing ${key} to Redis`, e);
  }
}

/**
 * Retrieve cached prior moderator content action for a post or comment
 * @param targetId A post (t3_) or comment (t1_) fullname
 * @param context A TriggerContext object
 * @returns A Promise resolving to the cached prior mod action, or undefined
 */
async function getCachedModAction(
  targetId: string,
  context: TriggerContext
): Promise<CachedModAction | undefined> {
  const key = `modaction:${targetId}`;
  let raw: string | undefined;
  try {
    raw = await context.redis.get(key);
  } catch (e) {
    logger.cache.error(`Error fetching cached mod action for ${targetId}`, e);
    return undefined;
  }

  if (!raw) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<CachedModAction>;
    if (typeof parsed.action === "string" && typeof parsed.moderator === "string") {
      logger.cache.info(`Retrieved cached mod action for ${targetId}: ${parsed.action} by ${parsed.moderator}`);
      return {
        action: parsed.action,
        moderator: parsed.moderator,
        ...(typeof parsed.timestamp === "number" ? { timestamp: parsed.timestamp } : {}),
      };
    }
  } catch {
    logger.cache.warn(`Ignored malformed cached mod action for ${targetId}`);
  }
  return undefined;
}

/**
 * Format a cached prior moderator action as a human-readable phrase
 * @param priorAction Cached prior moderator action
 * @returns Formatted description (e.g. "Previously removed by u/AutoModerator")
 */
export function formatPriorModAction(priorAction: CachedModAction): string {
  const actor =
    priorAction.moderator.toLowerCase() === "reddit"
      ? "reddit"
      : `u/${priorAction.moderator}`;

  switch (priorAction.action) {
    case "removecomment":
    case "removelink":
      return `Previously removed by ${actor}`;
    case "spamcomment":
    case "spamlink":
      return `Previously marked as spam by ${actor}`;
    case "approvecomment":
    case "approvelink":
      return `Previously approved by ${actor}`;
    default:
      return `Previously actioned (${priorAction.action}) by ${actor}`;
  }
}

/**
 * Return opposite content actions whose cooldown keys should be cleared on reversal
 * @param action Current ModAction string
 * @returns Array of opposite action names
 */
function getOppositeCooldownActions(action: string): string[] {
  switch (action) {
    case "approvecomment":
      return ["removecomment", "spamcomment"];
    case "removecomment":
    case "spamcomment":
      return ["approvecomment"];
    case "approvelink":
      return ["removelink", "spamlink"];
    case "removelink":
    case "spamlink":
      return ["approvelink"];
    default:
      return [];
  }
}

/**
 * Format diagnostic timing delta for a suppressed cooldown duplicate
 * @param prevRaw JSON string stored in Redis for the first trigger
 * @param nowMs Current epoch time in milliseconds
 * @param currentActionedAt Optional actionedAt epoch time in milliseconds
 * @returns Formatted timing suffix (e.g. ", 18.0s since previous, actionedAt +4.7s") or empty string
 */
function formatCooldownTiming(
  prevRaw: string | undefined,
  nowMs: number,
  currentActionedAt?: number
): string {
  if (!prevRaw) {
    return "";
  }
  try {
    const prev = JSON.parse(prevRaw) as { seenAt?: number; actionedAt?: number };
    const parts: string[] = [];
    if (typeof prev.seenAt === "number") {
      parts.push(`${((nowMs - prev.seenAt) / 1000).toFixed(1)}s since previous`);
    }
    if (typeof prev.actionedAt === "number" && currentActionedAt !== undefined) {
      const deltaSec = (currentActionedAt - prev.actionedAt) / 1000;
      const sign = deltaSec >= 0 ? "+" : "";
      parts.push(`actionedAt ${sign}${deltaSec.toFixed(1)}s`);
    }
    return parts.length ? `, ${parts.join(", ")}` : "";
  } catch {
    return "";
  }
}

/**
 * Describe why a post or comment was skipped from caching without logging raw user text
 * @param deleted Whether the trigger payload marked the item as deleted
 * @param fields Post/comment fields to check for redacted placeholders
 * @returns Skip reason string containing only safe flags and redacted placeholders
 */
function describeSkipReason(
  deleted: boolean | undefined,
  fields: { title?: string; body?: string }
): string {
  const reasons: string[] = [];
  if (deleted) {
    reasons.push("deleted=true");
  }
  if (fields.title && isRedactedContent(fields.title)) {
    reasons.push(`title=${fields.title.trim()}`);
  }
  if (fields.body && isRedactedContent(fields.body)) {
    reasons.push(`body=${fields.body.trim()}`);
  }
  return reasons.join(", ");
}

/**
 * Check whether text is a Reddit Admin removal placeholder (with or without inner whitespace)
 * @param text Optional text string
 * @returns True if text matches a Reddit removal placeholder
 */
export function isRemovedByReddit(text?: string): boolean {
  return Boolean(text && REMOVED_BY_REDDIT_REGEX.test(text.trim()));
}

/**
 * Check whether text is a redacted, removed, or deleted placeholder
 * @param text Optional text string
 * @returns True if text matches any redacted/deleted/removed placeholder
 */
export function isRedactedContent(text?: string): boolean {
  if (!text) {
    return false;
  }
  const trimmed = text.trim();
  return REMOVED_BY_REDDIT_REGEX.test(trimmed) || REDACTED_CONTENT_REGEX.test(trimmed);
}

/**
 * Diagnostic helper to log matching Mod Log metadata (`moderatorName`, `details`, `description`)
 * for confirmed Admin actions without recording raw post or comment text.
 */
async function logAdminModLogDetails(
  subredditName: string,
  action: string,
  eventId: string | undefined,
  contentTargetId: string | undefined,
  targetUser: string,
  localModerators: string[],
  context: TriggerContext
): Promise<void> {
  if (typeof context.reddit.getModerationLog !== "function") {
    return;
  }

  const labelTarget = contentTargetId || targetUser || subredditName;
  const localModSet = new Set(localModerators.map((m) => m.toLowerCase()));
  localModSet.add("automoderator");

  try {
    type ModLogType = Parameters<typeof context.reddit.getModerationLog>[0]["type"];
    const entries = await context.reddit
      .getModerationLog({
        subredditName,
        type: action as ModLogType,
        limit: 10,
      })
      .all();

    const isNonLocal = (modName: string) => !localModSet.has(modName.toLowerCase());
    const match =
      (eventId ? entries.find((entry) => entry.id === eventId) : undefined) ??
      (contentTargetId
        ? entries.find((entry) => entry.target?.id === contentTargetId && isNonLocal(entry.moderatorName))
        : undefined) ??
      (targetUser
        ? entries.find(
            (entry) =>
              entry.target?.author?.toLowerCase() === targetUser.toLowerCase() &&
              isNonLocal(entry.moderatorName)
          )
        : undefined);

    if (match) {
      logger.action.info(
        `Mod log details for ${action} on ${labelTarget}: id=${match.id}, mod=${match.moderatorName}, details=${JSON.stringify(match.details ?? "")}, description=${JSON.stringify(match.description ?? "")}`
      );
    } else {
      logger.action.info(
        `No matching mod log entry found for ${action} on ${labelTarget} (checked ${entries.length})`
      );
    }
  } catch (e) {
    logger.action.error(`Error fetching mod log details for ${action} on ${labelTarget}`, e);
  }
}

/**
 * Format fallback text for content removed by Reddit when original text is unavailable
 * @param createdAt Optional creation timestamp in milliseconds
 * @param redactedBeforeCaching Whether Reddit had already redacted the content at submission time
 * @returns Formatted fallback text string
 */
export function formatRemovedFallback(createdAt?: number, redactedBeforeCaching = false): string {
  if (createdAt) {
    const dateStr = new Date(createdAt).toLocaleDateString("fr-CA");
    if (redactedBeforeCaching) {
      return `[ Removed by Reddit ] (Submitted ${dateStr}, redacted before caching)`;
    }
    if (Date.now() - createdAt > CACHE_DURATION * 1000) {
      return `[ Removed by Reddit ] (Submitted ${dateStr}, exceeds 30-day cache)`;
    }
    return `[ Removed by Reddit ] (Submitted ${dateStr}, not cached)`;
  }
  return redactedBeforeCaching
    ? "[ Removed by Reddit ] (Redacted before caching)"
    : "[ Removed by Reddit ] (Not cached)";
}
