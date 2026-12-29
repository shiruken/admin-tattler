import { describe, expect, it, vi, beforeEach } from "vitest";
import { cacheComment, cacheModerators, cachePost, checkModAction, formatPriorModAction, formatRemovedFallback, isRedactedContent, isRemovedByReddit } from "./handlers.js";
import type { TriggerContext } from "@devvit/public-api";
import type { CommentSubmit, ModAction, PostSubmit, PostUpdate } from "@devvit/protos";

describe("handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("ok", { status: 200 })));
  });

  describe("cachePost", () => {
    it("caches post title, body, and url to Redis with expiration", async () => {
      const redisSet = vi.fn().mockResolvedValue("OK");

      const mockContext = {
        redis: {
          set: redisSet,
        },
      } as unknown as TriggerContext;

      const event: PostSubmit = {
        post: {
          id: "t3_post123",
          title: "Test Post Title",
          selftext: "Test post body content",
          url: "https://reddit.com/r/test/comments/post123",
        },
      } as unknown as PostSubmit;

      await cachePost(event, mockContext);

      expect(redisSet).toHaveBeenCalledWith(
        "t3_post123",
        JSON.stringify({
          title: "Test Post Title",
          body: "Test post body content",
          url: "https://reddit.com/r/test/comments/post123",
        }),
        {
          expiration: expect.any(Date),
        }
      );
    });

    it("does nothing when post or title is missing", async () => {
      const redisSet = vi.fn();
      const mockContext = {
        redis: { set: redisSet },
      } as unknown as TriggerContext;

      await cachePost({} as PostSubmit, mockContext);
      expect(redisSet).not.toHaveBeenCalled();
    });

    it("caches redacted [Removed by Reddit] placeholders on PostSubmit with nx while skipping deleted/removed posts", async () => {
      const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
      const consoleDebug = vi.spyOn(console, "debug").mockImplementation(() => {});
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const redisSet = vi
        .fn()
        .mockResolvedValueOnce("OK")
        .mockResolvedValueOnce("OK")
        .mockRejectedValueOnce(new Error("Redis write failed"));
      const getPostById = vi.fn().mockResolvedValue({
        title: "[Removed by Reddit]",
        body: "[Removed by Reddit]",
        url: "",
      });
      const mockContext = {
        appVersion: "0.9.8.1",
        redis: { set: redisSet },
        reddit: { getPostById },
      } as unknown as TriggerContext;

      await cachePost(
        { post: { id: "t3_p1", title: "[ Removed by Reddit ]", selftext: "text" } } as PostSubmit,
        mockContext
      );
      await cachePost(
        { post: { id: "t3_p2", title: "[deleted]", selftext: "text" } } as PostSubmit,
        mockContext
      );
      await cachePost(
        { post: { id: "t3_p3", title: "Valid Title", selftext: "[ Removed by Reddit ]" } } as PostSubmit,
        mockContext
      );
      await cachePost(
        { post: { id: "t3_p4", title: "[removed]", selftext: "text" } } as PostSubmit,
        mockContext
      );
      await cachePost(
        { post: { id: "t3_p5", title: "Valid Title", selftext: "[deleted]" } } as PostSubmit,
        mockContext
      );
      await cachePost(
        { post: { id: "t3_p6", title: "Valid Title", selftext: "[removed]" } } as PostSubmit,
        mockContext
      );
      await cachePost(
        { post: { id: "t3_p7", title: "Valid Title", selftext: "text", deleted: true } } as PostSubmit,
        mockContext
      );

      // Confirmed redacted PostSubmits (t3_p1, t3_p3) write with nx: true; [deleted]/[removed]/deleted:true are skipped
      expect(redisSet).toHaveBeenCalledTimes(2);
      expect(redisSet).toHaveBeenNthCalledWith(
        1,
        "t3_p1",
        JSON.stringify({ title: "[ Removed by Reddit ]", body: "text" }),
        { nx: true, expiration: expect.any(Date) }
      );
      expect(redisSet).toHaveBeenNthCalledWith(
        2,
        "t3_p3",
        JSON.stringify({ title: "Valid Title", body: "[ Removed by Reddit ]" }),
        { nx: true, expiration: expect.any(Date) }
      );
      // Only "[ Removed by Reddit ]" posts trigger live lookup, never [deleted]/[removed]/deleted:true
      expect(getPostById).toHaveBeenCalledTimes(2);
      expect(getPostById).toHaveBeenCalledWith("t3_p1");
      expect(getPostById).toHaveBeenCalledWith("t3_p3");
      expect(consoleLog).toHaveBeenCalledWith("[cache] [PostSubmit] Cached redacted placeholder for t3_p1: title=[ Removed by Reddit ]");
      expect(consoleLog).toHaveBeenCalledWith("[cache] [PostSubmit] Skipped caching t3_p2: title=[deleted]");
      expect(consoleLog).toHaveBeenCalledWith("[cache] [PostSubmit] Cached redacted placeholder for t3_p3: body=[ Removed by Reddit ]");
      expect(consoleLog).toHaveBeenCalledWith("[cache] [PostSubmit] Skipped caching t3_p4: title=[removed]");
      expect(consoleLog).toHaveBeenCalledWith("[cache] [PostSubmit] Skipped caching t3_p5: body=[deleted]");
      expect(consoleLog).toHaveBeenCalledWith("[cache] [PostSubmit] Skipped caching t3_p6: body=[removed]");
      expect(consoleDebug).toHaveBeenCalledWith("[debug] [cache] [PostSubmit] Skipped caching t3_p7: deleted=true");

      // In production (non-prerelease), deleted=true debug skip is suppressed while Redis write errors log at error
      consoleLog.mockClear();
      consoleDebug.mockClear();
      const prodContext = {
        appVersion: "0.9.8",
        redis: { set: redisSet },
        reddit: { getPostById },
      } as unknown as TriggerContext;
      await cachePost(
        { post: { id: "t3_p8", title: "Valid Title", selftext: "text", deleted: true } } as PostSubmit,
        prodContext
      );
      await cachePost(
        { post: { id: "t3_p9", title: "[Removed by Reddit]", selftext: "text" } } as PostSubmit,
        prodContext
      );
      expect(consoleDebug).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        "[cache] [PostSubmit] Error writing t3_p9 to Redis",
        expect.any(Error)
      );

      consoleLog.mockRestore();
      consoleDebug.mockRestore();
      consoleError.mockRestore();
    });

    it("recovers live post content when trigger payload is redacted as [Removed by Reddit] and handles API errors", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const redisSet = vi.fn().mockResolvedValue("OK");
      const getPostById = vi
        .fn()
        .mockResolvedValueOnce({
          title: "Recovered Post Title",
          body: "Recovered Post Body",
          url: "https://example.com/recovered",
        })
        .mockRejectedValueOnce(new Error("API 500"));

      const mockContext = {
        redis: { set: redisSet },
        reddit: { getPostById },
      } as unknown as TriggerContext;

      // 1. Redacted payload where live post is intact -> recovers and caches
      await cachePost(
        {
          post: {
            id: "t3_recover1",
            title: "[Removed by Reddit]",
            selftext: "[Removed by Reddit]",
            url: "",
            deleted: false,
          },
        } as PostSubmit,
        mockContext
      );
      expect(logSpy).toHaveBeenCalledWith(
        "[cache] [PostSubmit] Recovered live post data for t3_recover1 from redacted trigger payload"
      );
      expect(redisSet).toHaveBeenCalledWith(
        "t3_recover1",
        JSON.stringify({
          title: "Recovered Post Title",
          body: "Recovered Post Body",
          url: "https://example.com/recovered",
        }),
        { expiration: expect.any(Date) }
      );

      // 2. Redacted payload where getPostById throws -> warns and skips caching
      await cachePost(
        {
          post: {
            id: "t3_recover_err",
            title: "Normal Title",
            selftext: "[Removed by Reddit]",
            url: "",
            deleted: false,
          },
        } as PostSubmit,
        mockContext
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "[cache] [PostSubmit] Error fetching live post t3_recover_err after redacted trigger payload",
        expect.any(Error)
      );
      expect(redisSet).toHaveBeenCalledTimes(1);

      logSpy.mockRestore();
      warnSpy.mockRestore();
    });

    it("handles Redis write errors gracefully", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockContext = {
        redis: {
          set: vi.fn().mockRejectedValue(new Error("Redis write failure")),
        },
      } as unknown as TriggerContext;

      const event: PostSubmit = {
        post: {
          id: "t3_err1",
          title: "Error Post",
        },
      } as unknown as PostSubmit;

      await cachePost(event, mockContext);
      expect(consoleError).toHaveBeenCalledWith("[cache] [PostSubmit] Error writing t3_err1 to Redis", expect.any(Error));
      consoleError.mockRestore();
    });
  });

  describe("cacheComment", () => {
    it("caches comment body to Redis with expiration", async () => {
      const redisSet = vi.fn().mockResolvedValue("OK");

      const mockContext = {
        redis: {
          set: redisSet,
        },
      } as unknown as TriggerContext;

      const event: CommentSubmit = {
        comment: {
          id: "t1_comm123",
          body: "This is a comment body",
        },
      } as unknown as CommentSubmit;

      await cacheComment(event, mockContext);

      expect(redisSet).toHaveBeenCalledWith("t1_comm123", "This is a comment body", {
        expiration: expect.any(Date),
      });
    });

    it("does nothing when comment or body is missing", async () => {
      const redisSet = vi.fn();
      const mockContext = {
        redis: { set: redisSet },
      } as unknown as TriggerContext;

      await cacheComment({} as CommentSubmit, mockContext);
      expect(redisSet).not.toHaveBeenCalled();
    });

    it("caches redacted [Removed by Reddit] placeholder on CommentSubmit with nx while skipping deleted/removed comments", async () => {
      const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
      const consoleDebug = vi.spyOn(console, "debug").mockImplementation(() => {});
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const redisSet = vi
        .fn()
        .mockResolvedValueOnce("OK")
        .mockRejectedValueOnce(new Error("Redis write failed"));
      const getCommentById = vi.fn().mockResolvedValue({ body: "[Removed by Reddit]" });
      const mockContext = {
        appVersion: "0.9.8.1",
        redis: { set: redisSet },
        reddit: { getCommentById },
      } as unknown as TriggerContext;

      await cacheComment(
        { comment: { id: "t1_c1", body: "[ Removed by Reddit ]" } } as CommentSubmit,
        mockContext
      );
      await cacheComment(
        { comment: { id: "t1_c2", body: "[deleted]" } } as CommentSubmit,
        mockContext
      );
      await cacheComment(
        { comment: { id: "t1_c3", body: "[removed]" } } as CommentSubmit,
        mockContext
      );
      await cacheComment(
        { comment: { id: "t1_c4", body: "Valid text", deleted: true } } as CommentSubmit,
        mockContext
      );

      expect(redisSet).toHaveBeenCalledTimes(1);
      expect(redisSet).toHaveBeenCalledWith("t1_c1", "[ Removed by Reddit ]", {
        nx: true,
        expiration: expect.any(Date),
      });
      expect(getCommentById).toHaveBeenCalledTimes(1);
      expect(getCommentById).toHaveBeenCalledWith("t1_c1");
      expect(consoleLog).toHaveBeenCalledWith("[cache] [CommentSubmit] Cached redacted placeholder for t1_c1: body=[ Removed by Reddit ]");
      expect(consoleLog).toHaveBeenCalledWith("[cache] [CommentSubmit] Skipped caching t1_c2: body=[deleted]");
      expect(consoleLog).toHaveBeenCalledWith("[cache] [CommentSubmit] Skipped caching t1_c3: body=[removed]");
      expect(consoleDebug).toHaveBeenCalledWith("[debug] [cache] [CommentSubmit] Skipped caching t1_c4: deleted=true");

      consoleLog.mockClear();
      consoleDebug.mockClear();
      const prodContext = {
        appVersion: "0.9.8",
        redis: { set: redisSet },
        reddit: { getCommentById },
      } as unknown as TriggerContext;
      await cacheComment(
        { comment: { id: "t1_c5", body: "Valid text", deleted: true } } as CommentSubmit,
        prodContext
      );
      await cacheComment(
        { comment: { id: "t1_c6", body: "[Removed by Reddit]" } } as CommentSubmit,
        prodContext
      );
      expect(consoleDebug).not.toHaveBeenCalled();
      expect(consoleLog).not.toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        "[cache] [CommentSubmit] Error writing t1_c6 to Redis",
        expect.any(Error)
      );

      consoleLog.mockRestore();
      consoleDebug.mockRestore();
      consoleError.mockRestore();
    });

    it("recovers live comment text when trigger payload is redacted as [Removed by Reddit] and handles API errors", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const redisSet = vi.fn().mockResolvedValue("OK");
      const getCommentById = vi
        .fn()
        .mockResolvedValueOnce({ body: "Recovered live comment text" })
        .mockRejectedValueOnce(new Error("Comment API 503"));

      const mockContext = {
        redis: { set: redisSet },
        reddit: { getCommentById },
      } as unknown as TriggerContext;

      // 1. Redacted payload where live comment is intact -> recovers and caches
      await cacheComment(
        { comment: { id: "t1_recover1", body: "[Removed by Reddit]", deleted: false } } as CommentSubmit,
        mockContext
      );
      expect(logSpy).toHaveBeenCalledWith(
        "[cache] [CommentSubmit] Recovered live comment text for t1_recover1 from redacted trigger payload"
      );
      expect(redisSet).toHaveBeenCalledWith("t1_recover1", "Recovered live comment text", {
        expiration: expect.any(Date),
      });

      // 2. Redacted payload where getCommentById throws -> warns and skips caching
      await cacheComment(
        { comment: { id: "t1_recover_err", body: "[Removed by Reddit]", deleted: false } } as CommentSubmit,
        mockContext
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "[cache] [CommentSubmit] Error fetching live comment t1_recover_err after redacted trigger payload",
        expect.any(Error)
      );
      expect(redisSet).toHaveBeenCalledTimes(1);

      logSpy.mockRestore();
      warnSpy.mockRestore();
    });

    it("handles Redis write errors gracefully", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockContext = {
        redis: {
          set: vi.fn().mockRejectedValue(new Error("Redis comment write error")),
        },
      } as unknown as TriggerContext;

      const event: CommentSubmit = {
        comment: {
          id: "t1_errcomm",
          body: "Failing comment body",
        },
      } as unknown as CommentSubmit;

      await cacheComment(event, mockContext);
      expect(consoleError).toHaveBeenCalledWith("[cache] [CommentSubmit] Error writing t1_errcomm to Redis", expect.any(Error));
      consoleError.mockRestore();
    });
  });

  describe("cacheModerators", () => {
    it("fetches moderator usernames and stores them in Redis with 24-hour expiration", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const redisSet = vi.fn().mockResolvedValue("OK");
      const mockModerators = [{ username: "mod1" }, { username: "mod2" }];

      async function* getModeratorsGen() {
        for (const mod of mockModerators) {
          yield mod;
        }
      }

      const mockContext = {
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsubreddit",
            getModerators: vi.fn().mockReturnValue(getModeratorsGen()),
          }),
        },
        redis: {
          set: redisSet,
        },
      } as unknown as TriggerContext;

      const result = await cacheModerators(mockContext);

      expect(result).toEqual(["mod1", "mod2"]);
      expect(redisSet).toHaveBeenCalledWith("mods", "mod1,mod2", {
        expiration: expect.any(Date),
      });
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringMatching(/^\[modlist\] Wrote 2 moderators to Redis in \d+ms with 86400s TTL$/)
      );
      logSpy.mockRestore();
    });

    it("throws with elapsed time and fetched count when fetching moderators fails", async () => {
      async function* partialFailGen() {
        yield { username: "mod1" };
        throw new Error("Network timeout");
      }

      const mockContext = {
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsubreddit",
            getModerators: vi.fn().mockReturnValue(partialFailGen()),
          }),
        },
        redis: {
          set: vi.fn(),
        },
      } as unknown as TriggerContext;

      await expect(cacheModerators(mockContext)).rejects.toThrow(
        /^Error fetching modlist for r\/testsubreddit after \d+ms \(1 fetched\): Error: Network timeout$/
      );
    });

    it("throws when fetched moderator list is empty", async () => {
      async function* emptyGen() {}

      const mockContext = {
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsubreddit",
            getModerators: vi.fn().mockReturnValue(emptyGen()),
          }),
        },
        redis: {
          set: vi.fn(),
        },
      } as unknown as TriggerContext;

      await expect(cacheModerators(mockContext)).rejects.toThrow(
        "Fetched modlist for r/testsubreddit is empty, skipping cache update"
      );
    });

    it("logs an error if Redis write fails", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      async function* getModsGen() {
        yield { username: "mod1" };
      }

      const mockContext = {
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsubreddit",
            getModerators: vi.fn().mockReturnValue(getModsGen()),
          }),
        },
        redis: {
          set: vi.fn().mockRejectedValue(new Error("Redis mod failure")),
        },
      } as unknown as TriggerContext;

      await cacheModerators(mockContext);
      expect(consoleError).toHaveBeenCalledWith("[modlist] Error writing moderators to Redis", expect.any(Error));
      consoleError.mockRestore();
    });
  });

  describe("checkModAction", () => {
    const baseSettings = {
      sendModmail: true,
      webhookURL: "https://discord.com/api/webhooks/123/xyz",
      excludeContext: false,
      addModNote: true,
    };

    it("throws if missing action", async () => {
      const mockContext = {} as TriggerContext;
      await expect(checkModAction({} as ModAction, mockContext)).rejects.toThrow(
        "Missing `action` from ModActionTrigger event"
      );
    });

    it("logs warning and returns early if missing moderator", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const mockContext = {} as TriggerContext;
      await checkModAction({ action: "removelink" } as ModAction, mockContext);
      expect(warnSpy).toHaveBeenCalledWith(
        "[action] Missing or empty moderator in removelink ModActionTrigger event; skipping"
      );
      warnSpy.mockRestore();
    });

    it("logs warning and returns early if moderator name is empty", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const mockContext = {} as TriggerContext;
      await checkModAction(
        { action: "removelink", moderator: { name: "" } } as unknown as ModAction,
        mockContext
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "[action] Missing or empty moderator in removelink ModActionTrigger event; skipping"
      );
      warnSpy.mockRestore();
    });

    it("throws if missing subreddit", async () => {
      const mockContext = {} as TriggerContext;
      await expect(
        checkModAction(
          { action: "removelink", moderator: { name: "admin_user" } } as ModAction,
          mockContext
        )
      ).rejects.toThrow("Missing `subreddit` from ModActionTrigger event");
    });

    it("refreshes modlist when cache is empty or expired", async () => {
      async function* getModsGen() {
        yield { username: "autofetched_mod" };
      }
      const createModInboxConversation = vi.fn();
      const redisSet = vi.fn().mockResolvedValue("OK");
      const redisExpire = vi.fn().mockResolvedValue(1);

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockResolvedValue(null),
          set: redisSet,
          expire: redisExpire,
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue(getModsGen()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "autofetched_mod" },
        subreddit: { id: "t5_test", name: "testsub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(redisSet).toHaveBeenCalledWith("mods", "autofetched_mod", {
        expiration: expect.any(Date),
      });
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("performs live refresh when acting user is not in cached modlist and skips if confirmed", async () => {
      async function* getFreshModsGen() {
        yield { username: "existing_mod" };
        yield { username: "newly_added_mod" };
      }
      const createModInboxConversation = vi.fn();
      const redisSet = vi.fn().mockResolvedValue("OK");
      const redisExpire = vi.fn().mockResolvedValue(1);

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockResolvedValue("existing_mod"), // cached list is missing newly_added_mod
          set: redisSet,
          expire: redisExpire,
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue(getFreshModsGen()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "newly_added_mod" },
        subreddit: { id: "t5_test", name: "testsub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      // Verify fresh modlist was fetched and saved
      expect(redisSet).toHaveBeenCalledWith("mods", "existing_mod,newly_added_mod", {
        expiration: expect.any(Date),
      });
      // Verify no modmail alert sent because newly_added_mod was confirmed
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("continues to alert if live modlist refresh throws an error", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "existing_mod" : undefined)),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockRejectedValue(new Error("Rate limit")),
          getModerators: vi.fn().mockReturnValue({ all: vi.fn().mockResolvedValue([]) }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "suspected_admin" },
        subreddit: { id: "t5_test", name: "testsub" },
        targetPost: { id: "t3_post1", title: "Target Post" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(consoleError).toHaveBeenCalledWith("[action] Error performing live modlist refresh", expect.any(Error));
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      consoleError.mockRestore();
    });

    it("matches moderator usernames case-insensitively", async () => {
      const createModInboxConversation = vi.fn();
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockResolvedValue("LocalMod,SuperMod"),
        },
        reddit: {
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "localmod" }, // lowercase variant
        subreddit: { id: "t5_test", name: "testsub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("updates cached modlist on modlist change action and reuses fresh modlist", async () => {
      async function* getModsGen() {
        yield { username: "currentmod" };
        yield { username: "newmod" };
      }

      const redisSet = vi.fn().mockResolvedValue("OK");
      const redisGet = vi.fn().mockResolvedValue("currentmod");
      const getAllSettings = vi.fn().mockResolvedValue(baseSettings);
      const mockContext = {
        settings: {
          getAll: getAllSettings,
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue(getModsGen()),
          }),
        },
        redis: {
          set: redisSet,
          expire: vi.fn().mockResolvedValue(1),
          get: redisGet,
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "addmoderator",
        moderator: { name: "currentmod" },
        subreddit: { id: "t5_test", name: "testsub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(redisSet).toHaveBeenCalledWith("mods", "currentmod,newmod", {
        expiration: expect.any(Date),
      });
      // Reuses fresh modlist instead of reading from Redis again, and skips settings RPC for local mod
      expect(redisGet).not.toHaveBeenCalled();
      expect(getAllSettings).not.toHaveBeenCalled();
    });

    it("ignores actions performed by sub moderators", async () => {
      const createModInboxConversation = vi.fn();
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod,supermod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "localmod" },
        subreddit: { id: "t5_test", name: "testsub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("simulates admin action for sub moderators during playtest in admin_tattler_dev", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const mockContext = {
        appVersion: "0.8.1.2",
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("shiruken,othermod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "shiruken" },
        subreddit: { id: "t5_dev", name: "admin_tattler_dev" },
        targetPost: { id: "t3_pdev", title: "Test Playtest Post" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      const modmailArgs = createModInboxConversation.mock.calls[0][0];
      expect(modmailArgs.bodyMarkdown).toContain("**Anti-Evil Operations** has performed an action in r/admin_tattler_dev");
      expect(modmailArgs.bodyMarkdown).toContain("[**View Admin Modlog**](https://www.reddit.com/mod/admin_tattler_dev/log?moderatorNames=a)");
      expect(modmailArgs.bodyMarkdown).not.toContain("u/shiruken");
    });

    it("does not simulate admin action in admin_tattler_dev on production release version", async () => {
      const createModInboxConversation = vi.fn();
      const mockContext = {
        appVersion: "0.9.0",
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockResolvedValue("shiruken,othermod"),
        },
        reddit: {
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "shiruken" },
        subreddit: { id: "t5_dev", name: "admin_tattler_dev" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("does not simulate admin action on non-dev subreddit even with prerelease version", async () => {
      const createModInboxConversation = vi.fn();
      const mockContext = {
        appVersion: "0.8.2-0",
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "localmod" },
        subreddit: { id: "t5_live", name: "some_live_sub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("ignores AutoModerator and reddit actions", async () => {
      const createModInboxConversation = vi.fn();
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      await checkModAction(
        {
          action: "removelink",
          moderator: { name: "AutoModerator" },
          subreddit: { id: "t5_test", name: "testsub" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).not.toHaveBeenCalled();

      await checkModAction(
        {
          action: "removelink",
          moderator: { name: "reddit" },
          subreddit: { id: "t5_test", name: "testsub" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).not.toHaveBeenCalled();

      await checkModAction(
        {
          action: "removelink",
          moderator: { name: "Reddit" },
          subreddit: { id: "t5_test", name: "testsub" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).not.toHaveBeenCalled();

      await checkModAction(
        {
          action: "removelink",
          moderator: { name: "automoderator" },
          subreddit: { id: "t5_test", name: "testsub" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("ignores actions by [deleted] moderators", async () => {
      const createModInboxConversation = vi.fn();
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "[deleted]" },
        subreddit: { id: "t5_test", name: "testsub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("ignores moderator removing themselves", async () => {
      async function* getModsGen() {
        yield { username: "other_mod" };
      }
      const createModInboxConversation = vi.fn();
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockResolvedValue("other_mod"),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue(getModsGen()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removemoderator",
        moderator: { name: "departing_mod" },
        targetUser: { id: "t2_dep", name: "departing_mod" },
        subreddit: { id: "t5_test", name: "testsub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("notifies via modmail and webhooks when an admin post removal occurs", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const addModNote = vi.fn().mockResolvedValue(undefined);
      const getBannedUsers = vi.fn().mockResolvedValue({
        all: vi.fn().mockResolvedValue([]),
      });

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            webhookURL: "https://discord.com/api/webhooks/123/xyz",
            excludeContext: false,
            addModNote: true,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            if (key === "t3_post999")
              return Promise.resolve(
                JSON.stringify({
                  title: "Original Post Title",
                  body: "Original Post Body\n\nParagraph Two",
                  url: "https://example.com/original",
                })
              );
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
          zAdd: vi.fn().mockResolvedValue(1),
          zCard: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
          addModNote,
          getBannedUsers,
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "admin_colin" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: {
          id: "t3_post999",
          title: "[ Removed by Reddit ]",
          permalink: "/r/testsub/comments/post999",
          createdAt: Date.now() - 40 * 24 * 60 * 60 * 1000,
        },
        targetUser: {
          id: "t2_user999",
          name: "troublemaker",
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      // Verify modmail sent
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      const modmailArgs = createModInboxConversation.mock.calls[0][0];
      expect(modmailArgs.subredditId).toBe("t5_testsub");
      expect(modmailArgs.subject).toBe("Admin Action Detected: removelink");
      expect(modmailArgs.bodyMarkdown).toContain("u/admin_colin");
      expect(modmailArgs.bodyMarkdown).toContain("Original Post Title");
      expect(modmailArgs.bodyMarkdown).toContain("Original Post Body");
      expect(modmailArgs.bodyMarkdown).toContain(
        "Notification generated by [Admin Tattler](https://developers.reddit.com/apps/admin-tattler). Configure settings [here](https://developers.reddit.com/r/testsub/apps/admin-tattler)."
      );

      // Verify Discord webhook fetch called
      expect(globalThis.fetch).toHaveBeenCalledWith(
        "https://discord.com/api/webhooks/123/xyz",
        expect.objectContaining({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: expect.stringContaining("https://raw.githubusercontent.com/shiruken/admin-tattler/main/assets/icon.png"),
        })
      );

      // Verify mod note added
      expect(addModNote).toHaveBeenCalledWith({
        subreddit: "testsub",
        user: "troublemaker",
        redditId: "t3_post999",
        label: "ABUSE_WARNING",
        note: "Admin Removal",
      });
    });

    it("handles comment removals, cached comment retrieval, and Slack webhooks", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const addModNote = vi.fn().mockResolvedValue(undefined);
      const getBannedUsers = vi.fn().mockResolvedValue({
        all: vi.fn().mockResolvedValue([{ username: "spammer" }]),
      });

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            webhookURL: "https://hooks.slack.com/services/T00/B00/X",
            excludeContext: false,
            addModNote: true,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            if (key === "t1_comm999") return Promise.resolve("Cached comment text from Redis");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
          zAdd: vi.fn().mockResolvedValue(1),
          zCard: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
          addModNote,
          getBannedUsers,
        },
      } as unknown as TriggerContext;

      // 40 days ago (older than 30-day cache duration)
      const oldTimestamp = Date.now() - 40 * 24 * 60 * 60 * 1000;

      const event: ModAction = {
        action: "removecomment",
        moderator: { name: "[ Redacted ]" },
        subreddit: { id: "testsub", name: "testsub" }, // test prefixing t5_
        targetComment: {
          id: "t1_comm999",
          body: "[ Removed by Reddit ]",
          permalink: "/r/testsub/comments/123/_/comm999",
          createdAt: oldTimestamp,
        },
        targetUser: {
          id: "t2_spammer",
          name: "spammer",
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      // Modmail check
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      const modmailArgs = createModInboxConversation.mock.calls[0][0];
      expect(modmailArgs.subredditId).toBe("t5_testsub");
      expect(modmailArgs.bodyMarkdown).toContain("Anti-Evil Operations");
      expect(modmailArgs.bodyMarkdown).toContain("Cached comment text from Redis");
      expect(modmailArgs.bodyMarkdown).toContain("Banned in r/testsub");
      expect(modmailArgs.bodyMarkdown).not.toContain("Content Date:");

      // Slack webhook check
      expect(globalThis.fetch).toHaveBeenCalledWith(
        "https://hooks.slack.com/services/T00/B00/X",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining("*Comment (Cached):* Cached comment text from Redis"),
        })
      );

      // Mod note check for [ Redacted ] -> Anti-Evil Operations
      expect(addModNote).toHaveBeenCalledWith({
        subreddit: "testsub",
        user: "spammer",
        redditId: "t1_comm999",
        label: "ABUSE_WARNING",
        note: "Anti-Evil Operations Removal",
      });
    });

    it("handles post with direct link url and selftext without caching", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "spamlink",
        moderator: { name: "Reddit Legal" },
        subreddit: { id: "t5_sub", name: "sub" },
        targetPost: {
          id: "t3_linkpost",
          title: "Direct Link Post",
          url: "https://external-news.com/article",
          selftext: "Direct self text here",
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      const modmailArgs = createModInboxConversation.mock.calls[0][0];
      expect(modmailArgs.bodyMarkdown).toContain("Direct Link Post");
      expect(modmailArgs.bodyMarkdown).toContain("https://external-news.com/article");
      expect(modmailArgs.bodyMarkdown).toContain("Direct self text here");
    });

    it("handles removed post when Redis has invalid JSON or no cached post", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);

      // Test with invalid JSON in Redis
      const mockContextInvalidJson = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            if (key === "t3_invalid") return Promise.resolve("not-valid-json{{{");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const eventInvalid: ModAction = {
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_sub", name: "sub" },
        targetPost: {
          id: "t3_invalid",
          title: "[ Removed by Reddit ]",
        },
      } as unknown as ModAction;

      await checkModAction(eventInvalid, mockContextInvalidJson);
      expect(consoleError).toHaveBeenCalledWith("[cache] Error parsing JSON for t3_invalid", expect.any(Error));

      // Test when post is not found in Redis
      const mockContextNotFound = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const eventNotFound: ModAction = {
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_sub", name: "sub" },
        targetPost: {
          id: "t3_notfound",
          title: "[ Removed by Reddit ]",
        },
      } as unknown as ModAction;

      await checkModAction(eventNotFound, mockContextNotFound);
      consoleError.mockRestore();
    });

    it("handles removed comment when not found in Redis", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removecomment",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_sub", name: "sub" },
        targetComment: {
          id: "t1_notfound",
          body: "[ Removed by Reddit ]",
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
    });

    it("handles errors during modmail, webhook, and mod note dispatch gracefully", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            webhookURL: "https://hooks.slack.com/services/fail",
            excludeContext: false,
            addModNote: true,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
          zAdd: vi.fn().mockResolvedValue(1),
          zCard: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: {
            createModInboxConversation: vi.fn().mockRejectedValue(new Error("Modmail API fail")),
          },
          addModNote: vi.fn().mockRejectedValue(new Error("Mod note API fail")),
          getBannedUsers: vi.fn().mockResolvedValue({
            all: vi.fn().mockResolvedValue([]),
          }),
        },
      } as unknown as TriggerContext;

      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Slack webhook fetch fail")));

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "admin_tester" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: { id: "t3_p1", title: "Test" },
        targetUser: { id: "t2_u1", name: "user1" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(consoleError).toHaveBeenCalledWith(
        "[notify] Error sending modmail about removelink by admin_tester",
        expect.any(Error)
      );
      expect(consoleError).toHaveBeenCalledWith(
        "[notify] Error sending Slack message about removelink by admin_tester",
        expect.any(Error)
      );
      expect(consoleError).toHaveBeenCalledWith("[notify] Error adding mod note to t3_p1", expect.any(Error));

      consoleError.mockRestore();
    });

    it("handles Discord webhook fetch error gracefully", async () => {
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: false,
            webhookURL: "https://discord.com/api/webhooks/fail",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockResolvedValue("localmod"),
          set: vi.fn().mockResolvedValue("OK"),
          expire: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
        },
      } as unknown as TriggerContext;

      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Discord network error")));

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "admin_tester" },
        subreddit: { id: "t5_testsub", name: "testsub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(consoleError).toHaveBeenCalledWith(
        "[notify] Error sending Discord message about removelink by admin_tester",
        expect.any(Error)
      );
      consoleError.mockRestore();
    });

    it("formats uncached removed comment within 30 days with submission date", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const recentTimestamp = Date.now() - 5 * 24 * 60 * 60 * 1000;

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removecomment",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetComment: {
          id: "t1_recent_uncached",
          body: "[ Removed by Reddit ]",
          createdAt: recentTimestamp,
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      const modmailArgs = createModInboxConversation.mock.calls[0][0];
      const expectedDate = new Date(recentTimestamp).toLocaleDateString("fr-CA");
      expect(modmailArgs.bodyMarkdown).toContain(
        `* **Comment:** [ Removed by Reddit ] (Submitted ${expectedDate}, not cached)`
      );
    });

    it("formats uncached removed post with both title and body removed", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const oldTimestamp = new Date("2024-05-12T12:00:00Z").getTime();

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "Reddit Legal" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: {
          id: "t3_old_uncached",
          title: "[ Removed by Reddit ]",
          selftext: "[ Removed by Reddit ]",
          createdAt: oldTimestamp,
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      const modmailArgs = createModInboxConversation.mock.calls[0][0];
      expect(modmailArgs.bodyMarkdown).toContain(
        `* **Title:** [ Removed by Reddit ] (Submitted 2024-05-12, exceeds 30-day cache)`
      );
      expect(modmailArgs.bodyMarkdown).toContain(
        `* **Body:** [ Removed by Reddit ]`
      );
      // Ensure the note is not duplicated on the body
      expect(modmailArgs.bodyMarkdown).not.toContain(
        `* **Body:** [ Removed by Reddit ] (Submitted 2024-05-12`
      );
    });

    it("formats uncached removed post when only body was removed", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const recentTimestamp = Date.now() - 5 * 24 * 60 * 60 * 1000;

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: {
          id: "t3_body_only_removed",
          title: "Intact Post Title",
          selftext: "[ Removed by Reddit ]",
          createdAt: recentTimestamp,
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      const modmailArgs = createModInboxConversation.mock.calls[0][0];
      const expectedDate = new Date(recentTimestamp).toLocaleDateString("fr-CA");
      expect(modmailArgs.bodyMarkdown).toContain(`* **Title:** Intact Post Title`);
      expect(modmailArgs.bodyMarkdown).toContain(
        `* **Body:** [ Removed by Reddit ] (Submitted ${expectedDate}, not cached)`
      );
    });

    it("retries fetching cached post when created recently and uncached on first lookup", async () => {
      vi.useFakeTimers();
      try {
        const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
        let postFetchCount = 0;

        const mockContext = {
          settings: {
            getAll: vi.fn().mockResolvedValue(baseSettings),
          },
          redis: {
            get: vi.fn().mockImplementation((key: string) => {
              if (key === "mods") return Promise.resolve("localmod");
              if (key === "t3_race_post") {
                postFetchCount++;
                if (postFetchCount === 1) return Promise.resolve(null);
                return Promise.resolve(
                  JSON.stringify({
                    title: "Retried Post Title",
                    body: "Retried Post Body",
                  })
                );
              }
              return Promise.resolve(null);
            }),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {
            getCurrentSubreddit: vi.fn().mockResolvedValue({
              name: "testsub",
              getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
            }),
            modMail: { createModInboxConversation },
          },
        } as unknown as TriggerContext;

        const event: ModAction = {
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: {
            id: "t3_race_post",
            title: "[ Removed by Reddit ]",
            selftext: "[ Removed by Reddit ]",
            createdAt: Date.now() - 2000,
          },
        } as unknown as ModAction;

        const actionPromise = checkModAction(event, mockContext);
        await vi.advanceTimersByTimeAsync(1000);
        await actionPromise;

        expect(postFetchCount).toBe(2);
        const modmailArgs = createModInboxConversation.mock.calls[0][0];
        expect(modmailArgs.bodyMarkdown).toContain("Retried Post Title");
        expect(modmailArgs.bodyMarkdown).toContain("Retried Post Body");
        expect(modmailArgs.bodyMarkdown).toContain("Title (Cached)");
        expect(modmailArgs.bodyMarkdown).toContain("Body (Cached)");
      } finally {
        vi.useRealTimers();
      }
    });

    it("retries fetching cached comment when created recently and uncached on first lookup", async () => {
      vi.useFakeTimers();
      try {
        const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
        let commentFetchCount = 0;

        const mockContext = {
          settings: {
            getAll: vi.fn().mockResolvedValue(baseSettings),
          },
          redis: {
            get: vi.fn().mockImplementation((key: string) => {
              if (key === "mods") return Promise.resolve("localmod");
              if (key === "t1_race_comm") {
                commentFetchCount++;
                if (commentFetchCount === 1) return Promise.resolve(null);
                return Promise.resolve("Retried Comment Body");
              }
              return Promise.resolve(null);
            }),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {
            getCurrentSubreddit: vi.fn().mockResolvedValue({
              name: "testsub",
              getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
            }),
            modMail: { createModInboxConversation },
          },
        } as unknown as TriggerContext;

        const event: ModAction = {
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: {
            id: "t1_race_comm",
            body: "[ Removed by Reddit ]",
            createdAt: Date.now() - 1500,
          },
        } as unknown as ModAction;

        const actionPromise = checkModAction(event, mockContext);
        await vi.advanceTimersByTimeAsync(1000);
        await actionPromise;

        expect(commentFetchCount).toBe(2);
        const modmailArgs = createModInboxConversation.mock.calls[0][0];
        expect(modmailArgs.bodyMarkdown).toContain("Retried Comment Body");
        expect(modmailArgs.bodyMarkdown).toContain("Comment (Cached)");
      } finally {
        vi.useRealTimers();
      }
    });

    it("handles Redis read errors in getCachedPost gracefully and falls back to un-cached formatting", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const recentTimestamp = Date.now() - 5 * 24 * 60 * 60 * 1000;

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            if (key === "t3_err_post") return Promise.reject(new Error("Redis connection failure"));
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: {
          id: "t3_err_post",
          title: "[ Removed by Reddit ]",
          createdAt: recentTimestamp,
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(errorSpy).toHaveBeenCalledWith(
        "[cache] Error fetching cached post data for t3_err_post",
        expect.any(Error)
      );
      const modmailArgs = createModInboxConversation.mock.calls[0][0];
      const expectedDate = new Date(recentTimestamp).toLocaleDateString("fr-CA");
      expect(modmailArgs.bodyMarkdown).toContain(`[ Removed by Reddit ] (Submitted ${expectedDate}, not cached)`);
      errorSpy.mockRestore();
    });

    it("handles Redis read errors in getCachedComment gracefully and falls back to un-cached formatting", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const recentTimestamp = Date.now() - 5 * 24 * 60 * 60 * 1000;

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            if (key === "t1_err_comm") return Promise.reject(new Error("Redis connection failure"));
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removecomment",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetComment: {
          id: "t1_err_comm",
          body: "[ Removed by Reddit ]",
          createdAt: recentTimestamp,
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(errorSpy).toHaveBeenCalledWith(
        "[cache] Error fetching cached comment data for t1_err_comm",
        expect.any(Error)
      );
      const modmailArgs = createModInboxConversation.mock.calls[0][0];
      const expectedDate = new Date(recentTimestamp).toLocaleDateString("fr-CA");
      expect(modmailArgs.bodyMarkdown).toContain(`[ Removed by Reddit ] (Submitted ${expectedDate}, not cached)`);
      errorSpy.mockRestore();
    });

    it("handles Redis read errors in getCachedModerators gracefully and refreshes modlist from API", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.reject(new Error("Redis modlist read timeout"));
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "localmod" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: {
          id: "t3_post_mod_action",
          title: "Some Title",
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(errorSpy).toHaveBeenCalledWith(
        "[modlist] Error fetching cached modlist from Redis",
        expect.any(Error)
      );
      // Because localmod was fetched live from API, the action was ignored and no modmail sent
      expect(createModInboxConversation).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it("preserves unredacted post body when only title is removed and cache contains a body", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            if (key === "t3_partial_post") {
              return Promise.resolve(
                JSON.stringify({
                  title: "Original Post Title",
                  body: "Cached Post Body That Should Not Overwrite Live Body",
                })
              );
            }
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: {
          id: "t3_partial_post",
          title: "[ Removed by Reddit ]",
          selftext: "Live Intact Post Body From Event",
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      const modmailArgs = createModInboxConversation.mock.calls[0][0];
      expect(modmailArgs.bodyMarkdown).toContain("Original Post Title");
      expect(modmailArgs.bodyMarkdown).toContain("Title (Cached)");
      expect(modmailArgs.bodyMarkdown).toContain("Live Intact Post Body From Event");
      expect(modmailArgs.bodyMarkdown).not.toContain("Body (Cached)");
      expect(modmailArgs.bodyMarkdown).not.toContain("Cached Post Body That Should Not Overwrite Live Body");
    });

    it("sets Discord embed field name to URL (Cached) when cached URL is used", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: false,
            webhookURL: "https://discord.com/api/webhooks/123/xyz",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            if (key === "t3_url_post") {
              return Promise.resolve(
                JSON.stringify({
                  title: "Post With External URL",
                  url: "https://news.ycombinator.com",
                })
              );
            }
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: {
          id: "t3_url_post",
          title: "[ Removed by Reddit ]",
          // url omitted in event
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(fetchSpy).toHaveBeenCalledWith(
        "https://discord.com/api/webhooks/123/xyz",
        expect.objectContaining({
          body: expect.stringMatching(/"name":"URL \(Cached\)","value":"https:\/\/news\.ycombinator\.com"/),
        })
      );
      fetchSpy.mockRestore();
    });

    it("deduplicates mod actions when event.id matches a recently processed action", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      let dedupSetCount = 0;

      const mockContext = {
        appVersion: "0.9.8.1",
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockImplementation((key: string) => {
            if (key.startsWith("dedup:action:")) {
              dedupSetCount++;
              // First call succeeds ("OK"), second call fails (null/undefined)
              return dedupSetCount === 1 ? Promise.resolve("OK") : Promise.resolve(undefined);
            }
            return Promise.resolve("OK");
          }),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_unique123",
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: {
          id: "t3_post_dedup",
          title: "Some Title",
        },
      } as unknown as ModAction;

      // First run: should process and send modmail
      await checkModAction(event, mockContext);
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      expect(mockContext.redis.set).toHaveBeenCalledWith(
        "dedup:action:id:ModAction_unique123",
        "1",
        expect.objectContaining({ nx: true, expiration: expect.any(Date) })
      );
      expect(debugSpy).toHaveBeenCalledWith(
        "[debug] [action] Stored deduplication key dedup:action:id:ModAction_unique123"
      );

      // Second run (duplicate trigger): should be ignored
      await checkModAction(event, mockContext);
      expect(createModInboxConversation).toHaveBeenCalledTimes(1); // Still 1, not 2
      expect(logSpy).toHaveBeenCalledWith(
        "[action] Ignored duplicate removelink action (dedup:action:id:ModAction_unique123)"
      );
      debugSpy.mockRestore();
      logSpy.mockRestore();
    });

    it("deduplicates mod actions using fallback composite key when event.id is missing", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      let dedupSetCount = 0;
      const actionDate = new Date("2026-11-18T12:00:00Z");

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockImplementation((key: string) => {
            if (key.startsWith("dedup:action:")) {
              dedupSetCount++;
              return dedupSetCount === 1 ? Promise.resolve("OK") : Promise.resolve("");
            }
            return Promise.resolve("OK");
          }),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "removecomment",
        actionedAt: actionDate,
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetComment: {
          id: "t1_comm_dedup",
          body: "Comment Body",
        },
      } as unknown as ModAction;

      const expectedKey = `dedup:action:removecomment:t1_comm_dedup:${actionDate.getTime()}`;

      // First run: should process
      await checkModAction(event, mockContext);
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      expect(mockContext.redis.set).toHaveBeenCalledWith(
        expectedKey,
        "1",
        expect.objectContaining({ nx: true, expiration: expect.any(Date) })
      );

      // Second run (duplicate trigger): should be ignored
      await checkModAction(event, mockContext);
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith(
        `[action] Ignored duplicate removecomment action (${expectedKey})`
      );
      logSpy.mockRestore();
    });

    it("continues to alert if Redis error occurs during deduplication check (fails open)", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockImplementation((key: string) => {
            if (key.startsWith("dedup:action:")) {
              return Promise.reject(new Error("Redis dedup connection timeout"));
            }
            return Promise.resolve("OK");
          }),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_failopen",
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: {
          id: "t3_post_failopen",
          title: "Fail Open Title",
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);
      expect(errorSpy).toHaveBeenCalledWith(
        "[action] Error checking action deduplication for dedup:action:id:ModAction_failopen",
        expect.any(Error)
      );
      // Alerts should still be sent even if Redis deduplication failed
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      errorSpy.mockRestore();
    });

    it("suppresses shifted-timestamp duplicates via cooldown, logs timing deltas, clears on reversal, and fails open on Redis errors", async () => {
      vi.useFakeTimers();
      try {
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
        const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const createModInboxConversation = vi.fn().mockResolvedValue("conv_cd");
        const reply = vi.fn().mockResolvedValue(undefined);
        const store = new Map<string, string>();

        const redisGet = vi.fn().mockImplementation(async (key: string) => {
          if (key === "mods") return "localmod";
          return store.get(key);
        });
        const redisSet = vi.fn().mockImplementation(async (key: string, val: string, opts?: { nx?: boolean }) => {
          if (opts?.nx && store.has(key)) {
            return undefined;
          }
          store.set(key, val);
          return "OK";
        });
        const redisDel = vi.fn().mockImplementation(async (...keys: string[]) => {
          for (const key of keys) {
            store.delete(key);
          }
        });

        const mockContext = {
          settings: {
            getAll: vi.fn().mockResolvedValue(baseSettings),
          },
          redis: { get: redisGet, set: redisSet, del: redisDel },
          reddit: {
            getCurrentSubreddit: vi.fn().mockResolvedValue({
              name: "testsub",
              getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
            }),
            modMail: { createModInboxConversation, reply },
          },
        } as unknown as TriggerContext;

        const baseTime = new Date("2026-11-30T15:11:59.000Z");
        vi.setSystemTime(baseTime);

        // 1. First removecomment by [ Redacted ] -> alerts and stores cooldown key per (action, target)
        await checkModAction(
          {
            action: "removecomment",
            actionedAt: new Date(baseTime.getTime() - 10_000),
            moderator: { name: "[ Redacted ]" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetComment: { id: "t1_cd1", body: "Comment" },
          } as unknown as ModAction,
          mockContext
        );
        expect(createModInboxConversation).toHaveBeenCalledTimes(1);
        expect(store.has("dedup:recent:removecomment:t1_cd1")).toBe(true);

        // 2. Duplicate removecomment 18s later with shifted actionedAt (+4.7s) -> suppressed with timing log
        vi.setSystemTime(new Date(baseTime.getTime() + 18_000));
        await checkModAction(
          {
            action: "removecomment",
            actionedAt: new Date(baseTime.getTime() - 5_300),
            moderator: { name: "[ Redacted ]" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetComment: { id: "t1_cd1", body: "Comment" },
          } as unknown as ModAction,
          mockContext
        );
        expect(createModInboxConversation).toHaveBeenCalledTimes(1);
        expect(reply).not.toHaveBeenCalled();
        expect(logSpy).toHaveBeenCalledWith(
          "[action] Ignored duplicate removecomment by [ Redacted ] on t1_cd1 (dedup:recent:removecomment:t1_cd1, 18.0s since previous, actionedAt +4.7s)"
        );

        // 3. Duplicate attributed to Anti-Evil Operations with earlier actionedAt (-2.0s) also suppressed
        vi.setSystemTime(new Date(baseTime.getTime() + 20_000));
        await checkModAction(
          {
            action: "removecomment",
            actionedAt: new Date(baseTime.getTime() - 12_000),
            moderator: { name: "Anti-Evil Operations" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetComment: { id: "t1_cd1", body: "Comment" },
          } as unknown as ModAction,
          mockContext
        );
        expect(reply).not.toHaveBeenCalled();
        expect(logSpy).toHaveBeenCalledWith(
          "[action] Ignored duplicate removecomment by Anti-Evil Operations on t1_cd1 (dedup:recent:removecomment:t1_cd1, 20.0s since previous, actionedAt -2.0s)"
        );

        // 4. Same action on a DIFFERENT target comment is NOT suppressed
        await checkModAction(
          {
            action: "removecomment",
            actionedAt: new Date(baseTime.getTime() + 1_000),
            moderator: { name: "[ Redacted ]" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetComment: { id: "t1_cd2", body: "Other comment" },
          } as unknown as ModAction,
          mockContext
        );
        expect(createModInboxConversation).toHaveBeenCalledTimes(2);

        // 5. Opposite action (approvecomment, even by a different Admin label) is NOT suppressed AND clears removecomment/spamcomment cooldown keys
        await checkModAction(
          {
            action: "approvecomment",
            actionedAt: new Date(baseTime.getTime() + 2_000),
            moderator: { name: "Reddit Legal" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetComment: { id: "t1_cd1", body: "Comment" },
          } as unknown as ModAction,
          mockContext
        );
        expect(reply).toHaveBeenCalledTimes(1);
        expect(store.has("dedup:recent:removecomment:t1_cd1")).toBe(false);

        // 6. Re-removal immediately after reversal fires cleanly (cooldown was cleared)
        await checkModAction(
          {
            action: "removecomment",
            actionedAt: new Date(baseTime.getTime() + 3_000),
            moderator: { name: "Anti-Evil Operations" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetComment: { id: "t1_cd1", body: "Comment" },
          } as unknown as ModAction,
          mockContext
        );
        expect(reply).toHaveBeenCalledTimes(2);

        // 7. Post reversal clears opposite post cooldown keys (removelink <-> approvelink) and targetless action skips cooldown
        redisDel.mockRejectedValueOnce(new Error("del failed"));
        await checkModAction(
          {
            action: "removelink",
            moderator: { name: "Anti-Evil Operations" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetPost: { id: "t3_cd_post", title: "Post" },
          } as unknown as ModAction,
          mockContext
        );
        await checkModAction(
          {
            action: "approvelink",
            moderator: { name: "Anti-Evil Operations" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetPost: { id: "t3_cd_post", title: "Post" },
          } as unknown as ModAction,
          mockContext
        );
        expect(store.has("dedup:recent:removelink:t3_cd_post")).toBe(false);

        await checkModAction(
          {
            id: "ModAction_targetless",
            action: "editsettings",
            moderator: { name: "Anti-Evil Operations" },
            subreddit: { id: "t5_testsub", name: "testsub" },
          } as unknown as ModAction,
          mockContext
        );
        expect(createModInboxConversation).toHaveBeenCalledTimes(4);

        // 8. Cooldown diagnostic timing fallbacks: empty prevRaw, malformed JSON, empty object, and redis.get error
        store.set("dedup:recent:removelink:t3_empty", "");
        await checkModAction(
          {
            id: "ModAction_cd_empty",
            action: "removelink",
            moderator: { name: "Anti-Evil Operations" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetPost: { id: "t3_empty", title: "Post" },
          } as unknown as ModAction,
          mockContext
        );
        store.set("dedup:recent:removelink:t3_badjson", "{bad");
        await checkModAction(
          {
            id: "ModAction_cd_badjson",
            action: "removelink",
            moderator: { name: "Anti-Evil Operations" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetPost: { id: "t3_badjson", title: "Post" },
          } as unknown as ModAction,
          mockContext
        );
        store.set("dedup:recent:removelink:t3_emptyobj", "{}");
        await checkModAction(
          {
            id: "ModAction_cd_emptyobj",
            action: "removelink",
            moderator: { name: "Anti-Evil Operations" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetPost: { id: "t3_emptyobj", title: "Post" },
          } as unknown as ModAction,
          mockContext
        );
        redisGet.mockImplementationOnce(async () => "localmod").mockRejectedValueOnce(new Error("get failed"));
        await checkModAction(
          {
            id: "ModAction_cd_geterr",
            action: "removelink",
            moderator: { name: "Anti-Evil Operations" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetPost: { id: "t3_empty", title: "Post" },
          } as unknown as ModAction,
          mockContext
        );
        expect(createModInboxConversation).toHaveBeenCalledTimes(4);

        // 9. Redis set error on cooldown check fails open and still alerts
        redisSet.mockImplementationOnce(async () => "OK").mockRejectedValueOnce(new Error("cooldown set failed"));
        await checkModAction(
          {
            id: "ModAction_cd_seterr",
            action: "removelink",
            moderator: { name: "Anti-Evil Operations" },
            subreddit: { id: "t5_testsub", name: "testsub" },
            targetPost: { id: "t3_seterr", title: "Post" },
          } as unknown as ModAction,
          mockContext
        );
        expect(errorSpy).toHaveBeenCalledWith(
          "[action] Error checking cooldown deduplication for dedup:recent:removelink:t3_seterr",
          expect.any(Error)
        );
        expect(createModInboxConversation).toHaveBeenCalledTimes(5);

        debugSpy.mockRestore();
        logSpy.mockRestore();
        errorSpy.mockRestore();
      } finally {
        vi.useRealTimers();
      }
    });

    it("continues to alert and logs error if getBannedUsers throws an error", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          getBannedUsers: vi.fn().mockRejectedValue(new Error("Reddit ban API timeout")),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_banned_err",
        action: "banuser",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetUser: { id: "t2_targetuser", name: "baduser" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(errorSpy).toHaveBeenCalledWith(
        "[action] Error checking ban status for u/baduser",
        expect.any(Error)
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      // Verify message contains target user without the "(Banned in r/testsub)" tag
      expect(createModInboxConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          bodyMarkdown: expect.stringContaining("* **Target User:** u/baduser\n"),
        })
      );
      errorSpy.mockRestore();
    });

    it("falls back to context.subredditId when event.subreddit.id is missing or needs t5_ prefix", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);

      const mockContext = {
        subredditId: "context_sub_id",
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_no_sub_id",
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { name: "testsub" }, // No id
        targetPost: { id: "t3_post_no_sub_id", title: "Test" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(createModInboxConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          subredditId: "t5_context_sub_id",
        })
      );
    });

    it("ignores admin actions cleanly when all reporting routes and mod notes are disabled", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const redisSet = vi.fn().mockResolvedValue("OK");

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockResolvedValue("localmod"),
          set: redisSet,
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_disabled_routes",
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetPost: { id: "t3_post_disabled", title: "Test" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(logSpy).toHaveBeenCalledWith(
        "[action] Ignored removelink by Anti-Evil Operations: all reporting routes, mod notes, and removal protection are disabled"
      );
      expect(createModInboxConversation).not.toHaveBeenCalled();
      expect(redisSet).not.toHaveBeenCalled();
      logSpy.mockRestore();
    });

    it("adds mod note when addModNote is true even if all reporting routes are disabled", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const addModNote = vi.fn().mockResolvedValue(undefined);
      const redisSet = vi.fn().mockResolvedValue("OK");

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: true,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation((key: string) => {
            if (key === "mods") return Promise.resolve("localmod");
            return Promise.resolve(null);
          }),
          set: redisSet,
          zAdd: vi.fn().mockResolvedValue(1),
          zCard: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() { yield { username: "localmod" }; })()),
          }),
          getBannedUsers: vi.fn().mockResolvedValue({ all: vi.fn().mockResolvedValue([]) }),
          modMail: { createModInboxConversation },
          addModNote,
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_modnote_only",
        action: "removelink",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetUser: { id: "t2_targetuser", name: "spammer" },
        targetPost: { id: "t3_post_modnote_only", title: "Test Spam" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(addModNote).toHaveBeenCalledWith(
        expect.objectContaining({
          subreddit: "testsub",
          user: "spammer",
          redditId: "t3_post_modnote_only",
          note: "Anti-Evil Operations Removal",
        })
      );
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("updates cached modlist on modlist change even when all reporting routes are disabled", async () => {
      const redisSet = vi.fn().mockResolvedValue("OK");

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockResolvedValue("localmod"),
          set: redisSet,
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue((async function*() {
              yield { username: "localmod" };
              yield { username: "newmod" };
            })()),
          }),
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        action: "addmoderator",
        moderator: { name: "localmod" },
        targetUser: { id: "t2_newmod", name: "newmod" },
        subreddit: { id: "t5_testsub", name: "testsub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      // Verify modlist was refreshed and written to Redis
      expect(redisSet).toHaveBeenCalledWith(
        "mods",
        "localmod,newmod",
        expect.objectContaining({ expiration: expect.any(Date) })
      );
    });

    it("ignores unsticky action when targetComment.deleted is true in event payload", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const getCommentById = vi.fn();

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCommentById,
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_unsticky_proto_deleted",
        action: "unsticky",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetComment: {
          id: "t1_deleted_sticky",
          body: "Original sticky text",
          deleted: true,
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(getCommentById).not.toHaveBeenCalled();
      expect(createModInboxConversation).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        "[action] Ignored unsticky on deleted content (t1_deleted_sticky)"
      );
      logSpy.mockRestore();
    });

    it("ignores unsticky action when live getCommentById shows deleted comment despite intact event payload", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const getCommentById = vi.fn().mockResolvedValue({
        authorName: "[deleted]",
        body: "[deleted]",
        removed: false,
      });

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCommentById,
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_unsticky_live_deleted_comment",
        action: "unsticky",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetUser: { id: "t2_bot", name: "only-flairs" },
        targetComment: {
          id: "t1_phwbv0n",
          body: "Commenting on this post is currently restricted...",
          deleted: false,
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(getCommentById).toHaveBeenCalledWith("t1_phwbv0n");
      expect(createModInboxConversation).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        "[action] Ignored unsticky on deleted content (t1_phwbv0n)"
      );
      logSpy.mockRestore();
    });

    it("ignores unsticky action when live getCommentById throws not found", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const getCommentById = vi.fn().mockRejectedValue(new Error("not found"));

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCommentById,
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_unsticky_not_found_comment",
        action: "unsticky",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetComment: {
          id: "t1_gone",
          body: "Some text",
          deleted: false,
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(createModInboxConversation).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        "[action] Ignored unsticky on deleted content (t1_gone)"
      );
      logSpy.mockRestore();
    });

    it("alerts on unsticky when live getCommentById confirms comment is still live", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const getCommentById = vi.fn().mockResolvedValue({
        authorName: "some_mod",
        body: "Active sticky comment",
        removed: false,
      });

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCommentById,
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_unsticky_live_comment",
        action: "unsticky",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetComment: {
          id: "t1_live_sticky",
          body: "Active sticky comment",
          deleted: false,
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(getCommentById).toHaveBeenCalledWith("t1_live_sticky");
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
    });

    it("fails open and alerts on unsticky if getCommentById throws a transient API error", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const getCommentById = vi.fn().mockRejectedValue(new Error("503 Service Unavailable"));

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCommentById,
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_unsticky_comment_api_err",
        action: "unsticky",
        moderator: { name: "Anti-Evil Operations" },
        subreddit: { id: "t5_testsub", name: "testsub" },
        targetComment: {
          id: "t1_err_sticky",
          body: "Some text",
          deleted: false,
        },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(errorSpy).toHaveBeenCalledWith(
        "[action] Error checking deletion status for t1_err_sticky",
        expect.any(Error)
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      errorSpy.mockRestore();
    });

    it("ignores unsticky action on deleted post via live getPostById and handles no post / API errors", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const getPostById = vi
        .fn()
        .mockResolvedValueOnce({
          authorName: "[deleted]",
          body: "[deleted]",
          title: "Old Sticky Post",
          removed: false,
        })
        .mockRejectedValueOnce(new Error("no post t3_purged_post"))
        .mockRejectedValueOnce(new Error("500 Internal Server Error"));

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getPostById,
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      // 1. Live post shows deleted author/body -> ignored
      await checkModAction(
        {
          id: "ModAction_unsticky_post_1",
          action: "unsticky",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_del_post", title: "Old Sticky Post", deleted: false },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        "[action] Ignored unsticky on deleted content (t3_del_post)"
      );

      // 2. Post not found ("no post ...") -> ignored
      await checkModAction(
        {
          id: "ModAction_unsticky_post_2",
          action: "unsticky",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_purged_post", title: "Purged Post", deleted: false },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).not.toHaveBeenCalled();

      // 3. Transient API error -> fails open and alerts
      await checkModAction(
        {
          id: "ModAction_unsticky_post_3",
          action: "unsticky",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_err_post", title: "Error Post", deleted: false },
        } as unknown as ModAction,
        mockContext
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[action] Error checking deletion status for t3_err_post",
        expect.any(Error)
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);

      // 4. Unsticky with neither targetComment nor targetPost -> alerts
      await checkModAction(
        {
          id: "ModAction_unsticky_no_target",
          action: "unsticky",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(2);

      logSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("logs error when Slack or Discord webhook returns a non-OK HTTP status", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      const makeContext = (webhookURL: string) =>
        ({
          settings: {
            getAll: vi.fn().mockResolvedValue({
              sendModmail: false,
              webhookURL,
              excludeContext: false,
              addModNote: false,
            }),
          },
          redis: {
            get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {},
        }) as unknown as TriggerContext;

      // Slack 400 Bad Request
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("invalid_blocks", { status: 400, statusText: "Bad Request" }))
      );
      await checkModAction(
        {
          id: "ModAction_slack_400",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_slack400", title: "Test" },
        } as unknown as ModAction,
        makeContext("https://hooks.slack.com/services/T00/B00/X")
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[notify] Error sending Slack message about removelink by Anti-Evil Operations",
        expect.objectContaining({ message: "HTTP 400 Bad Request" })
      );
      expect(logSpy).not.toHaveBeenCalledWith(
        "[notify] Sent Slack message about removelink by Anti-Evil Operations"
      );

      // Discord 429 Too Many Requests
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("rate limited", { status: 429, statusText: "Too Many Requests" }))
      );
      await checkModAction(
        {
          id: "ModAction_discord_429",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_disc429", title: "Test" },
        } as unknown as ModAction,
        makeContext("https://discord.com/api/webhooks/123/xyz")
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[notify] Error sending Discord message about removelink by Anti-Evil Operations",
        expect.objectContaining({ message: "HTTP 429 Too Many Requests" })
      );
      expect(logSpy).not.toHaveBeenCalledWith(
        "[notify] Sent Discord message about removelink by Anti-Evil Operations"
      );

      errorSpy.mockRestore();
      logSpy.mockRestore();
    });

    it("caps Slack context block text to 3000 chars and Discord URL field to 1024 chars", async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const longUrl = "https://example.com/" + "a".repeat(1200);
      const longTitle = "T".repeat(300);
      const longBody = "B".repeat(2600);

      const makeContext = (webhookURL: string) =>
        ({
          settings: {
            getAll: vi.fn().mockResolvedValue({
              sendModmail: false,
              webhookURL,
              excludeContext: false,
              addModNote: false,
            }),
          },
          redis: {
            get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {},
        }) as unknown as TriggerContext;

      // Slack
      await checkModAction(
        {
          id: "ModAction_slack_cap",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: {
            id: "t3_slack_cap",
            permalink: "/r/testsub/comments/slack_cap/test/",
            url: longUrl,
            title: longTitle,
            selftext: longBody,
          },
        } as unknown as ModAction,
        makeContext("https://hooks.slack.com/services/T00/B00/X")
      );
      const slackCall = fetchMock.mock.calls[0];
      expect(slackCall[1].headers).toEqual({ "Content-Type": "application/json" });
      const slackBody = JSON.parse(slackCall[1].body);
      expect(slackBody.text).toBe("Anti-Evil Operations has performed an action in r/testsub");
      const slackText = slackBody.attachments[0].blocks[0].elements[0].text as string;
      expect(slackText.length).toBeLessThanOrEqual(3000);
      expect(slackText.endsWith(" [Truncated]")).toBe(true);

      // Slack with a 2700-char body and short header fits within 3000 chars without truncating
      await checkModAction(
        {
          id: "ModAction_slack_full_budget",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: {
            id: "t1_slack_2700",
            body: "C".repeat(2700),
          },
        } as unknown as ModAction,
        makeContext("https://hooks.slack.com/services/T00/B00/X")
      );
      const slackFullBody = JSON.parse(fetchMock.mock.calls[1][1].body);
      const slackFullText = slackFullBody.attachments[0].blocks[0].elements[0].text as string;
      expect(slackFullText.length).toBeGreaterThan(2700);
      expect(slackFullText).not.toContain("[Truncated]");

      // Discord
      await checkModAction(
        {
          id: "ModAction_discord_cap",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: {
            id: "t3_discord_cap",
            url: longUrl,
            title: longTitle,
            selftext: longBody,
          },
        } as unknown as ModAction,
        makeContext("https://discord.com/api/webhooks/123/xyz")
      );
      const discordBody = JSON.parse(fetchMock.mock.calls[2][1].body);
      expect(discordBody.allowed_mentions).toEqual({ parse: [] });
      const urlField = discordBody.embeds[0].fields.find((f: { name: string }) => f.name === "URL");
      expect(urlField.value.length).toBe(1024);
      const bodyField = discordBody.embeds[0].fields.find((f: { name: string }) => f.name === "Body");
      expect(bodyField.value.length).toBeLessThanOrEqual(1024);
      expect(bodyField.value.endsWith(" [Truncated]")).toBe(true);
      const modlogField = discordBody.embeds[0].fields.find((f: { name: string }) => f.name === "Modlog");
      expect(modlogField).toEqual({
        name: "Modlog",
        value: "[View Admin Modlog](https://www.reddit.com/mod/testsub/log?moderatorNames=a)",
      });

      // Modmail body > 9000 chars appends " [Truncated]"
      const createModInboxConversation = vi.fn().mockResolvedValue("conv_long_modmail");
      await checkModAction(
        {
          id: "ModAction_modmail_cap",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: {
            id: "t1_modmail_long",
            body: "M".repeat(9500),
          },
        } as unknown as ModAction,
        {
          settings: {
            getAll: vi.fn().mockResolvedValue({
              sendModmail: true,
              webhookURL: "",
              excludeContext: false,
              addModNote: false,
            }),
          },
          redis: {
            get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {
            modMail: { createModInboxConversation },
          },
        } as unknown as TriggerContext
      );
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).toContain(" [Truncated]");
    });

    it("continues to alert if cacheModerators fails during a modlist change action by an Admin", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue(baseSettings),
        },
        redis: {
          get: vi.fn().mockResolvedValue("localmod"),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockRejectedValue(new Error("Reddit API 500")),
          getBannedUsers: vi.fn().mockResolvedValue({ all: vi.fn().mockResolvedValue([]) }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      const event: ModAction = {
        id: "ModAction_admin_addmod_err",
        action: "addmoderator",
        moderator: { name: "Anti-Evil Operations" },
        targetUser: { id: "t2_newadminmod", name: "newadminmod" },
        subreddit: { id: "t5_testsub", name: "testsub" },
      } as unknown as ModAction;

      await checkModAction(event, mockContext);

      expect(errorSpy).toHaveBeenCalledWith(
        "[modlist] Error updating cached modlist on addmoderator",
        expect.any(Error)
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      errorSpy.mockRestore();
    });

    it("does not fetch settings for ignored AutoModerator, reddit, [deleted], or local moderator actions", async () => {
      const getAllSettings = vi.fn().mockResolvedValue(baseSettings);
      const mockContext = {
        settings: { getAll: getAllSettings },
        redis: {
          get: vi.fn().mockResolvedValue("localmod"),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {},
      } as unknown as TriggerContext;

      for (const name of ["AutoModerator", "reddit", "[deleted]", "localmod"]) {
        await checkModAction(
          {
            action: "removecomment",
            moderator: { name },
            subreddit: { id: "t5_testsub", name: "testsub" },
          } as unknown as ModAction,
          mockContext
        );
      }

      expect(getAllSettings).not.toHaveBeenCalled();
    });

    it("avoids redundant live modlist refresh when a named Admin performs a modlist change action", async () => {
      const getCurrentSubreddit = vi.fn().mockResolvedValue({
        name: "testsub",
        getModerators: vi.fn().mockReturnValue((async function* () { yield { username: "localmod" }; })()),
      });
      const createModInboxConversation = vi.fn().mockResolvedValue(undefined);
      const redisGet = vi.fn();

      const mockContext = {
        settings: { getAll: vi.fn().mockResolvedValue(baseSettings) },
        redis: {
          get: redisGet,
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          getCurrentSubreddit,
          getBannedUsers: vi.fn().mockResolvedValue({ all: vi.fn().mockResolvedValue([]) }),
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      await checkModAction(
        {
          id: "ModAction_named_admin_addmod",
          action: "addmoderator",
          moderator: { name: "spez" },
          targetUser: { id: "t2_other", name: "newmod" },
          subreddit: { id: "t5_testsub", name: "testsub" },
        } as unknown as ModAction,
        mockContext
      );

      // Fetched modlist once on addmoderator; neither re-read from Redis nor refreshed a second time
      expect(getCurrentSubreddit).toHaveBeenCalledTimes(1);
      expect(redisGet).not.toHaveBeenCalled();
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
    });

    it("archives modmail conversation when archiveModmail is enabled and handles archive errors gracefully", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi
        .fn()
        .mockResolvedValueOnce("conv_123")
        .mockResolvedValueOnce("conv_456")
        .mockResolvedValueOnce("conv_789");
      const archiveConversation = vi
        .fn()
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error("Archive permission error"));

      const makeContext = (archiveModmail: boolean) =>
        ({
          settings: {
            getAll: vi.fn().mockResolvedValue({
              ...baseSettings,
              webhookURL: "",
              addModNote: false,
              archiveModmail,
            }),
          },
          redis: {
            get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {
            modMail: { createModInboxConversation, archiveConversation },
          },
        }) as unknown as TriggerContext;

      // 1. archiveModmail: true -> archives conversation
      await checkModAction(
        {
          id: "ModAction_archive_1",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_arch1", title: "Test 1" },
        } as unknown as ModAction,
        makeContext(true)
      );
      expect(archiveConversation).toHaveBeenCalledWith("conv_123");
      expect(logSpy).toHaveBeenCalledWith("[notify] Archived modmail conversation conv_123");

      // 2. archiveModmail: true, archiveConversation throws -> logs error gracefully
      await checkModAction(
        {
          id: "ModAction_archive_2",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_arch2", title: "Test 2" },
        } as unknown as ModAction,
        makeContext(true)
      );
      expect(archiveConversation).toHaveBeenCalledWith("conv_456");
      expect(errorSpy).toHaveBeenCalledWith(
        "[notify] Error archiving modmail conversation conv_456",
        expect.any(Error)
      );

      // 3. archiveModmail: false -> does not archive
      await checkModAction(
        {
          id: "ModAction_archive_3",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_arch3", title: "Test 3" },
        } as unknown as ModAction,
        makeContext(false)
      );
      expect(archiveConversation).toHaveBeenCalledTimes(2);

      logSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("prepends [Notification] to Modmail subject when modmailNotification is enabled", async () => {
      const createModInboxConversation = vi.fn().mockResolvedValue("conv_notif");
      const archiveConversation = vi.fn().mockResolvedValue({});

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            modmailNotification: true,
            archiveModmail: true,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          modMail: {
            createModInboxConversation,
            archiveConversation,
          },
        },
      } as unknown as TriggerContext;

      await checkModAction(
        {
          id: "ModAction_notif_folder",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_notif1", body: "Test comment" },
        } as unknown as ModAction,
        mockContext
      );

      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      expect(createModInboxConversation).toHaveBeenCalledWith(
        expect.objectContaining({
          subredditId: "t5_testsub",
          subject: "[Notification] Admin Action Detected: removecomment",
        })
      );
      expect(archiveConversation).toHaveBeenCalledWith("conv_notif");
    });

    it("dispatches to multiple comma-separated Slack and Discord webhooks", async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: false,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL:
              " https://hooks.slack.com/services/T1/B1/X , https://discord.com/api/webhooks/1/a, https://discord.com/api/webhooks/2/b , https://hooks.slack.com/services/T1/B1/X ",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {},
      } as unknown as TriggerContext;

      await checkModAction(
        {
          id: "ModAction_multi_webhook",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_multi", title: "Multi Webhook Post" },
        } as unknown as ModAction,
        mockContext
      );

      // 1 deduplicated Slack webhook + 2 distinct Discord webhooks = 3 calls
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[0][0]).toBe("https://hooks.slack.com/services/T1/B1/X");
      expect(fetchMock.mock.calls[1][0]).toBe("https://discord.com/api/webhooks/1/a");
      expect(fetchMock.mock.calls[2][0]).toBe("https://discord.com/api/webhooks/2/b");
    });

    it("caches prior content actions by local mods, AutoModerator, and reddit, and includes the latest in Admin notifications", async () => {
      const store = new Map<string, string>([["mods", "localmod"]]);
      const redisGet = vi.fn().mockImplementation(async (key: string) => store.get(key));
      const redisSet = vi.fn().mockImplementation(async (key: string, value: string, opts?: { nx?: boolean }) => {
        if (opts?.nx && store.has(key)) return undefined;
        store.set(key, value);
        return "OK";
      });
      const createModInboxConversation = vi.fn().mockResolvedValue("conv_prior");
      const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL: "https://hooks.slack.com/services/T1/B1/X, https://discord.com/api/webhooks/1/a",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: redisGet,
          set: redisSet,
        },
        reddit: {
          modMail: {
            createModInboxConversation,
          },
        },
      } as unknown as TriggerContext;

      // 1. AutoModerator removes a comment -> cached under modaction:t1_prior1
      await checkModAction(
        {
          action: "removecomment",
          moderator: { name: "AutoModerator" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prior1", body: "Comment body" },
        } as unknown as ModAction,
        mockContext
      );
      expect(store.get("modaction:t1_prior1")).toBe(
        JSON.stringify({ action: "removecomment", moderator: "AutoModerator" })
      );

      // 2. Local mod approves the same comment -> overwrites modaction:t1_prior1 with latest action
      await checkModAction(
        {
          action: "approvecomment",
          moderator: { name: "localmod" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prior1", body: "Comment body" },
        } as unknown as ModAction,
        mockContext
      );
      expect(store.get("modaction:t1_prior1")).toBe(
        JSON.stringify({ action: "approvecomment", moderator: "localmod" })
      );

      // 3. reddit removes a post -> cached under modaction:t3_prior2
      await checkModAction(
        {
          action: "removelink",
          moderator: { name: "reddit" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_prior2", title: "Post title" },
        } as unknown as ModAction,
        mockContext
      );
      expect(store.get("modaction:t3_prior2")).toBe(
        JSON.stringify({ action: "removelink", moderator: "reddit" })
      );

      // 4. Non-content local mod action (e.g. lock) is NOT cached
      await checkModAction(
        {
          action: "lock",
          moderator: { name: "localmod" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_lockonly", title: "Locked post" },
        } as unknown as ModAction,
        mockContext
      );
      expect(store.has("modaction:t3_lockonly")).toBe(false);

      // 5. AEO removes the comment -> Modmail, Slack, and Discord all include "(Previously approved by u/localmod)"
      await checkModAction(
        {
          id: "ModAction_prior_aeo",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prior1", body: "Comment body" },
        } as unknown as ModAction,
        mockContext
      );

      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).toContain(
        "* **Action:** `removecomment` (Previously approved by u/localmod)"
      );

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const slackBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(slackBody.attachments[0].blocks[0].elements[0].text).toContain(
        "*Action:* `removecomment` (Previously approved by u/localmod)"
      );

      const discordBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
      expect(discordBody.embeds[0].fields[0]).toEqual({
        name: "Action",
        value: "`removecomment` (Previously approved by u/localmod)",
      });

      // 6. AEO removes the post previously removed by reddit -> shows "(Previously removed by reddit)"
      await checkModAction(
        {
          id: "ModAction_prior_reddit",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_prior2", title: "Post title" },
        } as unknown as ModAction,
        mockContext
      );

      expect(createModInboxConversation).toHaveBeenCalledTimes(2);
      expect(createModInboxConversation.mock.calls[1][0].bodyMarkdown).toContain(
        "* **Action:** `removelink` (Previously removed by reddit)"
      );
    });

    it("caches prior mod action after live modlist refresh and handles Redis errors gracefully", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const redisSet = vi
        .fn()
        .mockResolvedValueOnce("OK") // cacheModerators("mods", ...)
        .mockRejectedValueOnce(new Error("Redis write failed")); // cacheModAction("modaction:t1_newmod", ...)

      const refreshContext = {
        settings: { getAll: vi.fn() },
        redis: {
          get: vi.fn().mockResolvedValue("oldmod"),
          set: redisSet,
        },
        reddit: {
          getCurrentSubreddit: vi.fn().mockResolvedValue({
            name: "testsub",
            getModerators: vi.fn().mockReturnValue(
              (async function* () {
                yield { username: "oldmod" };
                yield { username: "freshmod" };
              })()
            ),
          }),
        },
      } as unknown as TriggerContext;

      await checkModAction(
        {
          action: "removecomment",
          moderator: { name: "freshmod" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_newmod", body: "Comment" },
        } as unknown as ModAction,
        refreshContext
      );

      expect(redisSet).toHaveBeenCalledWith(
        "modaction:t1_newmod",
        JSON.stringify({ action: "removecomment", moderator: "freshmod" }),
        expect.objectContaining({ expiration: expect.any(Date) })
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[cache] Error writing modaction:t1_newmod to Redis",
        expect.any(Error)
      );

      // Also verify getCachedModAction handles Redis read errors and malformed JSON gracefully
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue("conv_err");
      const readErrContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => {
            if (key === "mods") return "localmod";
            if (key === "modaction:t1_readerr") throw new Error("Redis read failed");
            if (key === "modaction:t1_badjson") return "{not valid json";
            return undefined;
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          modMail: {
            createModInboxConversation,
          },
        },
      } as unknown as TriggerContext;

      await checkModAction(
        {
          id: "ModAction_prior_readerr",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_readerr", body: "Comment" },
        } as unknown as ModAction,
        readErrContext
      );

      expect(errorSpy).toHaveBeenCalledWith(
        "[cache] Error fetching cached mod action for t1_readerr",
        expect.any(Error)
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).toContain(
        "* **Action:** `removecomment`\n"
      );

      await checkModAction(
        {
          id: "ModAction_prior_badjson",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_badjson", body: "Comment" },
        } as unknown as ModAction,
        readErrContext
      );
      expect(warnSpy).toHaveBeenCalledWith(
        "[cache] Ignored malformed cached mod action for t1_badjson"
      );

      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("matches target ID to action type, ignores subsequent out-of-order mod actions, and skips lookup in addModNote-only mode", async () => {
      const store = new Map<string, string>([["mods", "localmod"]]);
      const redisGet = vi.fn().mockImplementation(async (key: string) => store.get(key));
      const redisSet = vi.fn().mockImplementation(async (key: string, value: string, opts?: { nx?: boolean }) => {
        if (opts?.nx && store.has(key)) return undefined;
        store.set(key, value);
        return "OK";
      });
      const createModInboxConversation = vi.fn().mockResolvedValue("conv_ts");
      const reply = vi.fn().mockResolvedValue({});
      const addModNote = vi.fn().mockResolvedValue({});

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: redisGet,
          set: redisSet,
          del: vi.fn().mockImplementation(async (...keys: string[]) => {
            for (const key of keys) store.delete(key);
          }),
          zAdd: vi.fn().mockResolvedValue(1),
          zCard: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          modMail: {
            createModInboxConversation,
            reply,
          },
          addModNote,
        },
      } as unknown as TriggerContext;

      // 1. removecomment missing targetComment.id (even with targetPost.id set) does NOT pollute parent post cache
      await checkModAction(
        {
          action: "removecomment",
          moderator: { name: "AutoModerator" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_parent_only", title: "Parent post" },
          targetComment: { id: "" },
        } as unknown as ModAction,
        mockContext
      );
      expect(store.has("modaction:t3_parent_only")).toBe(false);

      // 2. removelink with empty proto3 targetComment.id ("") still caches under targetPost.id with timestamp
      const modTime = new Date("2026-11-20T10:00:05.000Z");
      await checkModAction(
        {
          action: "removelink",
          actionedAt: modTime,
          moderator: { name: "localmod" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_post_ts", title: "Post" },
          targetComment: { id: "" },
        } as unknown as ModAction,
        mockContext
      );
      expect(store.get("modaction:t3_post_ts")).toBe(
        JSON.stringify({ action: "removelink", moderator: "localmod", timestamp: modTime.getTime() })
      );

      // 3. Admin action that actually happened EARLIER than the cached mod action (out-of-order delivery) omits "Previously ..."
      await checkModAction(
        {
          id: "ModAction_earlier_admin",
          action: "removelink",
          actionedAt: new Date("2026-11-20T10:00:00.000Z"),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_post_ts", title: "Post" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).toContain(
        "* **Action:** `removelink`\n"
      );
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).not.toContain("Previously");

      // 4. Admin action that happened LATER than the cached mod action DOES include "Previously ..." (threaded reply)
      await checkModAction(
        {
          id: "ModAction_later_admin",
          action: "approvelink",
          actionedAt: new Date("2026-11-20T10:00:10.000Z"),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_post_ts", title: "Post" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply.mock.calls[0][0].body).toContain(
        "* **Action:** `approvelink` (Previously removed by u/localmod)"
      );

      // 5. addModNote-only mode (no Modmail or webhooks) skips modaction Redis lookup
      redisGet.mockClear();
      const modNoteOnlyContext = {
        ...mockContext,
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: false,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: true,
          }),
        },
        reddit: {
          addModNote,
          getBannedUsers: vi.fn().mockResolvedValue({ all: vi.fn().mockResolvedValue([]) }),
        },
      } as unknown as TriggerContext;

      await checkModAction(
        {
          id: "ModAction_modnote_only",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_post_ts", title: "Post" },
          targetUser: { name: "baduser" },
        } as unknown as ModAction,
        modNoteOnlyContext
      );
      expect(redisGet).not.toHaveBeenCalledWith("modaction:t3_post_ts");
      expect(addModNote).toHaveBeenCalledTimes(1);
    });

    it("ignores actions performed by the app account without fetching modlist or settings", async () => {
      const redisGet = vi.fn();
      const getAllSettings = vi.fn();
      const createModInboxConversation = vi.fn();

      const baseAppContext = {
        appVersion: "0.9.1.1",
        settings: { getAll: getAllSettings },
        redis: { get: redisGet, set: vi.fn() },
        reddit: { modMail: { createModInboxConversation } },
      } as unknown as TriggerContext;

      // Default appSlug fallback ("admin-tattler"), even during playtest in admin_tattler_dev
      await checkModAction(
        {
          action: "addnote",
          moderator: { name: "Admin-Tattler" },
          subreddit: { id: "t5_dev", name: "admin_tattler_dev" },
        } as unknown as ModAction,
        baseAppContext
      );

      // Explicit context.appSlug match
      await checkModAction(
        {
          action: "addnote",
          moderator: { name: "custom-tattler" },
          subreddit: { id: "t5_testsub", name: "testsub" },
        } as unknown as ModAction,
        { ...baseAppContext, appSlug: "custom-tattler" } as unknown as TriggerContext
      );

      expect(redisGet).not.toHaveBeenCalled();
      expect(getAllSettings).not.toHaveBeenCalled();
      expect(createModInboxConversation).not.toHaveBeenCalled();
    });

    it("skips caching [Removed by Reddit] without inner spaces and ignores redacted cached values on read", async () => {
      const redisSet = vi.fn().mockResolvedValue("OK");
      const mockCacheContext = {
        redis: { set: redisSet },
        reddit: {
          getCommentById: vi.fn().mockResolvedValue({ body: "[Removed by Reddit]" }),
          getPostById: vi.fn().mockResolvedValue({ title: "[Removed by Reddit]", body: "[Removed by Reddit]", url: "" }),
        },
      } as unknown as TriggerContext;

      // CommentUpdate / PostUpdate with "[Removed by Reddit]" (no spaces) must NOT overwrite Redis,
      // and logs event type + redaction reason at info level without raw text
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      await cacheComment(
        {
          type: "CommentUpdate",
          comment: { id: "t1_nospaces", body: "[Removed by Reddit]", deleted: false },
          previousBody: "Original comment text",
        } as unknown as CommentSubmit,
        mockCacheContext
      );
      await cacheComment(
        {
          comment: { id: "t1_nospaces_empty", body: "[Removed by Reddit]", deleted: false },
          previousBody: "",
        } as unknown as CommentSubmit,
        mockCacheContext
      );
      await cachePost(
        {
          post: { id: "t3_nospaces", title: "[Removed by Reddit]", selftext: "", url: "", deleted: false },
          previousBody: "[deleted]",
        } as unknown as PostSubmit,
        mockCacheContext
      );
      await cachePost(
        {
          type: "PostUpdate",
          post: { id: "t3_nospaces_body", title: "Valid title", selftext: "[Removed by Reddit]", url: "", deleted: false },
        } as unknown as PostSubmit,
        mockCacheContext
      );
      expect(redisSet).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        "[cache] [CommentUpdate] Skipped caching t1_nospaces: body=[Removed by Reddit]"
      );
      expect(logSpy).toHaveBeenCalledWith(
        "[cache] [CommentUpdate] Skipped caching t1_nospaces_empty: body=[Removed by Reddit]"
      );
      expect(logSpy).toHaveBeenCalledWith(
        "[cache] [PostUpdate] Skipped caching t3_nospaces: title=[Removed by Reddit]"
      );
      logSpy.mockRestore();

      // Reading a cached "[Removed by Reddit]" placeholder reports "redacted before caching" without "(Cached)" or 1s retry
      const createModInboxConversation = vi.fn().mockResolvedValue("conv_polluted");
      const nowMs = Date.now();
      const todayStr = new Date(nowMs).toLocaleDateString("fr-CA");
      const pollutedContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => {
            if (key === "mods") return "localmod";
            if (key === "t1_polluted") return "[Removed by Reddit]";
            if (key === "t3_polluted") return JSON.stringify({ title: "[Removed by Reddit]", body: "[deleted]", url: "" });
            if (key === "t3_body_redacted") return JSON.stringify({ title: "Visible Title", body: "[Removed by Reddit]", url: "" });
            return undefined;
          }),
          set: vi.fn().mockResolvedValue("OK"),
        },
        reddit: {
          modMail: { createModInboxConversation },
        },
      } as unknown as TriggerContext;

      await checkModAction(
        {
          id: "ModAction_polluted_comment",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_polluted", body: "[Removed by Reddit]", createdAt: nowMs },
        } as unknown as ModAction,
        pollutedContext
      );
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).toContain(
        `* **Comment:** [ Removed by Reddit ] (Submitted ${todayStr}, redacted before caching)`
      );
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).not.toContain("(Cached)");
      // Confirm no 1s retry was performed since the placeholder was already in Redis
      expect(
        (pollutedContext.redis.get as ReturnType<typeof vi.fn>).mock.calls.filter(([k]) => k === "t1_polluted")
      ).toHaveLength(1);

      await checkModAction(
        {
          id: "ModAction_polluted_post",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_polluted", title: "[Removed by Reddit]", selftext: "[Removed by Reddit]" },
        } as unknown as ModAction,
        pollutedContext
      );
      expect(createModInboxConversation.mock.calls[1][0].bodyMarkdown).toContain(
        "* **Title:** [ Removed by Reddit ] (Redacted before caching)"
      );
      expect(createModInboxConversation.mock.calls[1][0].bodyMarkdown).not.toContain("(Cached)");

      await checkModAction(
        {
          id: "ModAction_body_redacted_post",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_body_redacted", title: "Visible Title", selftext: "[Removed by Reddit]", createdAt: nowMs },
        } as unknown as ModAction,
        pollutedContext
      );
      expect(createModInboxConversation.mock.calls[2][0].bodyMarkdown).toContain(
        `* **Body:** [ Removed by Reddit ] (Submitted ${todayStr}, redacted before caching)`
      );
      expect(createModInboxConversation.mock.calls[2][0].bodyMarkdown).not.toContain("(Cached)");
    });

    it("adds an unlabeled approval Mod Note on Admin content approvals and handles errors gracefully", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const addModNote = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("Add approval note failed"));

      const mockContext = {
        appSlug: "admin-tattler",
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: false,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: true,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
          zRem: vi.fn().mockResolvedValue(0),
          zCard: vi.fn().mockResolvedValue(0),
        },
        reddit: {
          getBannedUsers: vi.fn().mockResolvedValue({ all: vi.fn().mockResolvedValue([]) }),
          getModerators: vi.fn().mockResolvedValue({ all: vi.fn().mockResolvedValue([{ username: "localmod" }]) }),
          addModNote,
        },
      } as unknown as TriggerContext;

      // 1. Anti-Evil Operations approvecomment -> unlabeled "Approved by Anti-Evil Operations" note
      await checkModAction(
        {
          id: "ModAction_approve_note_1",
          action: "approvecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_reinstated", body: "Restored comment" },
          targetUser: { name: "appealed_user" },
        } as unknown as ModAction,
        mockContext
      );

      expect(addModNote).toHaveBeenNthCalledWith(1, {
        subreddit: "testsub",
        user: "appealed_user",
        redditId: "t1_reinstated",
        note: "Approved by Anti-Evil Operations",
      });

      // 2. Reddit Legal approvelink -> unlabeled "Approved by Reddit Legal" note
      await checkModAction(
        {
          id: "ModAction_approve_note_2",
          action: "approvelink",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_reinstated", title: "Restored post" },
          targetUser: { name: "appealed_user" },
        } as unknown as ModAction,
        mockContext
      );

      expect(addModNote).toHaveBeenNthCalledWith(2, {
        subreddit: "testsub",
        user: "appealed_user",
        redditId: "t3_reinstated",
        note: "Approved by Reddit Legal",
      });

      // 3. Named Admin account approvelink -> unlabeled "Approved by Reddit Admin" note
      await checkModAction(
        {
          id: "ModAction_approve_note_3",
          action: "approvelink",
          moderator: { name: "named_admin" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_named_admin", title: "Restored post" },
          targetUser: { name: "appealed_user" },
        } as unknown as ModAction,
        mockContext
      );

      expect(addModNote).toHaveBeenNthCalledWith(3, {
        subreddit: "testsub",
        user: "appealed_user",
        redditId: "t3_named_admin",
        note: "Approved by Reddit Admin",
      });

      // 4. addModNote rejects -> logs error gracefully
      await checkModAction(
        {
          id: "ModAction_approve_note_err",
          action: "approvecomment",
          moderator: { name: "[ Redacted ]" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_note_err", body: "Restored comment" },
          targetUser: { name: "appealed_user" },
        } as unknown as ModAction,
        mockContext
      );

      expect(addModNote).toHaveBeenNthCalledWith(4, {
        subreddit: "testsub",
        user: "appealed_user",
        redditId: "t1_note_err",
        note: "Approved by Anti-Evil Operations",
      });
      expect(errorSpy).toHaveBeenCalledWith(
        "[notify] Error adding approval mod note to t1_note_err",
        expect.any(Error)
      );

      // 5. Admin approvecomment on AutoModerator, [deleted], or when addModNote is disabled -> skips addModNote
      addModNote.mockClear();
      await checkModAction(
        {
          id: "ModAction_approve_automod",
          action: "approvecomment",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_automod_note", body: "AutoMod comment" },
          targetUser: { name: "AutoModerator" },
        } as unknown as ModAction,
        mockContext
      );
      await checkModAction(
        {
          id: "ModAction_approve_deleted_user",
          action: "approvecomment",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_deleted_user_note", body: "Deleted user comment" },
          targetUser: { name: "[deleted]" },
        } as unknown as ModAction,
        mockContext
      );
      expect(addModNote).not.toHaveBeenCalled();

      const notesDisabledContext = {
        ...mockContext,
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        reddit: {
          ...mockContext.reddit,
          modMail: { createModInboxConversation: vi.fn().mockResolvedValue("conv_no_notes") },
        },
      } as unknown as TriggerContext;

      await checkModAction(
        {
          id: "ModAction_approve_notes_off",
          action: "approvecomment",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_notes_off", body: "Restored comment" },
          targetUser: { name: "appealed_user" },
        } as unknown as ModAction,
        notesDisabledContext
      );
      expect(addModNote).not.toHaveBeenCalled();

      errorSpy.mockRestore();
    });

    it("threads follow-up Admin actions on the same content into the original Modmail conversation and falls back cleanly", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const store = new Map<string, string>([["mods", "localmod"]]);
      const redisGet = vi.fn().mockImplementation(async (key: string) => store.get(key));
      const redisSet = vi.fn().mockImplementation(async (key: string, value: string, opts?: { nx?: boolean }) => {
        if (opts?.nx && store.has(key)) return undefined;
        store.set(key, value);
        return "OK";
      });
      const createModInboxConversation = vi
        .fn()
        .mockResolvedValueOnce("conv_orig_comment")
        .mockResolvedValueOnce("conv_new_post")
        .mockResolvedValueOnce("conv_fallback_reply");
      const reply = vi
        .fn()
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error("Conversation archived/locked"));
      const archiveConversation = vi.fn().mockResolvedValue({});

      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            modmailNotification: false,
            archiveModmail: true,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: redisGet,
          set: redisSet,
        },
        reddit: {
          modMail: {
            createModInboxConversation,
            reply,
            archiveConversation,
          },
        },
      } as unknown as TriggerContext;

      // 1. Admin removes comment -> creates Modmail and caches modmail:t1_thread1
      await checkModAction(
        {
          id: "ModAction_thread_rem1",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_thread1", body: "Original comment" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).toContain(
        "\n\n*Notification generated by [Admin Tattler](https://developers.reddit.com/apps/admin-tattler). " +
          "Configure settings [here](https://developers.reddit.com/r/testsub/apps/admin-tattler).*"
      );
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).not.toContain("---");
      expect(store.get("modmail:t1_thread1")).toBe("conv_orig_comment");

      // 2. Admin approves same comment -> replies to conv_orig_comment with isInternal: true (without footer), refreshes TTL, and re-archives
      redisSet.mockClear();
      await checkModAction(
        {
          id: "ModAction_thread_app1",
          action: "approvecomment",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_thread1", body: "Original comment" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1); // Did NOT create a new thread
      expect(reply).toHaveBeenCalledTimes(1);
      expect(reply).toHaveBeenCalledWith(
        expect.objectContaining({
          conversationId: "conv_orig_comment",
          isInternal: true,
          body: expect.stringContaining("**Reddit Legal** has performed an action in r/testsub"),
        })
      );
      expect(reply.mock.calls[0][0].body).not.toContain("Notification generated by [Admin Tattler]");
      expect(redisSet).toHaveBeenCalledWith(
        "modmail:t1_thread1",
        "conv_orig_comment",
        expect.objectContaining({ expiration: expect.any(Date) })
      );
      expect(archiveConversation).toHaveBeenCalledTimes(2);
      expect(archiveConversation).toHaveBeenLastCalledWith("conv_orig_comment");

      // 3. Admin locks a post (no cached conversation) -> creates new conversation and caches modmail:t3_nocache,
      //    then Admin removes the same post -> threads onto conv_new_post
      await checkModAction(
        {
          id: "ModAction_thread_lock_post",
          action: "lock",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_nocache", title: "Post" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(2);
      expect(store.get("modmail:t3_nocache")).toBe("conv_new_post");

      await checkModAction(
        {
          id: "ModAction_thread_rem_post",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_nocache", title: "Post" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(2);
      expect(reply).toHaveBeenCalledTimes(2);
      expect(reply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          conversationId: "conv_new_post",
          isInternal: true,
          body: expect.stringContaining("* **Action:** `removelink`"),
        })
      );

      // 4. Follow-up action where reply throws -> warns and falls back to createModInboxConversation
      await checkModAction(
        {
          id: "ModAction_thread_app_fail",
          action: "lock",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_thread1", body: "Original comment" },
        } as unknown as ModAction,
        mockContext
      );
      expect(reply).toHaveBeenCalledTimes(3);
      expect(warnSpy).toHaveBeenCalledWith(
        "[notify] Error replying to modmail conversation conv_orig_comment; creating new conversation",
        expect.any(Error)
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(3);
      expect(createModInboxConversation.mock.calls[2][0].bodyMarkdown).toContain(
        "*Notification generated by [Admin Tattler](https://developers.reddit.com/apps/admin-tattler)."
      );
      expect(store.get("modmail:t1_thread1")).toBe("conv_fallback_reply");

      // 4b. User-only Admin action (no targetPost/targetComment) -> creates new conversation with footer and does not touch modmail:* cache
      createModInboxConversation.mockResolvedValueOnce("conv_user_only");
      redisGet.mockClear();
      redisSet.mockClear();
      await checkModAction(
        {
          id: "ModAction_thread_user_only",
          action: "banuser",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetUser: { id: "t2_banned", name: "banned_user" },
        } as unknown as ModAction,
        {
          ...mockContext,
          reddit: {
            ...mockContext.reddit,
            getBannedUsers: vi.fn().mockResolvedValue({ all: vi.fn().mockResolvedValue([]) }),
          },
        } as unknown as TriggerContext
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(4);
      expect(createModInboxConversation.mock.calls[3][0].bodyMarkdown).toContain(
        "*Notification generated by [Admin Tattler](https://developers.reddit.com/apps/admin-tattler)."
      );
      expect(redisGet.mock.calls.some(([key]) => String(key).startsWith("modmail:"))).toBe(false);
      expect(redisSet.mock.calls.some(([key]) => String(key).startsWith("modmail:"))).toBe(false);

      // 5. Redis errors when caching or fetching modmail conversation ID are handled gracefully
      const errRedisContext = {
        ...mockContext,
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => {
            if (key === "mods") return "localmod";
            if (key === "modmail:t1_rediserr") throw new Error("Redis get failed");
            return undefined;
          }),
          set: vi.fn().mockImplementation(async (key: string) => {
            if (key === "modmail:t1_rediserr") throw new Error("Redis set failed");
            return "OK";
          }),
        },
        reddit: {
          modMail: {
            createModInboxConversation: vi.fn().mockResolvedValue("conv_rediserr"),
            reply: vi.fn(),
            archiveConversation: vi.fn().mockResolvedValue({}),
          },
        },
      } as unknown as TriggerContext;

      await checkModAction(
        {
          id: "ModAction_modmail_set_err",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_rediserr", body: "Test" },
        } as unknown as ModAction,
        errRedisContext
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[cache] Error writing modmail:t1_rediserr to Redis",
        expect.any(Error)
      );

      await checkModAction(
        {
          id: "ModAction_modmail_get_err",
          action: "approvecomment",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_rediserr", body: "Test" },
        } as unknown as ModAction,
        errRedisContext
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[cache] Error fetching cached modmail conversation for t1_rediserr",
        expect.any(Error)
      );

      warnSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("falls back to single-user moderator lookup when full modlist refresh fails and keeps alerting on known Admins", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const createModInboxConversation = vi.fn().mockResolvedValue("conv_fallback");
      const redisSet = vi.fn().mockResolvedValue("OK");

      // 1. Live refresh fails on a newly added local mod -> single-user lookup confirms mod -> skipped + modaction cached
      const getModeratorsMatch = vi.fn().mockReturnValue({
        all: vi.fn().mockResolvedValue([{ username: "NewlyAddedMod" }]),
      });
      await checkModAction(
        {
          id: "ModAction_fallback_mod",
          action: "removecomment",
          moderator: { name: "newlyaddedmod" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_fb_mod", body: "Comment" },
        } as unknown as ModAction,
        {
          settings: { getAll: vi.fn().mockResolvedValue(baseSettings) },
          redis: {
            get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "existing_mod" : undefined)),
            set: redisSet,
          },
          reddit: {
            getCurrentSubreddit: vi.fn().mockRejectedValue(new Error("User data is missing from response")),
            getModerators: getModeratorsMatch,
            modMail: { createModInboxConversation },
          },
        } as unknown as TriggerContext
      );
      expect(getModeratorsMatch).toHaveBeenCalledWith({ subredditName: "testsub", username: "newlyaddedmod" });
      expect(createModInboxConversation).not.toHaveBeenCalled();
      expect(redisSet).toHaveBeenCalledWith(
        "modaction:t1_fb_mod",
        JSON.stringify({ action: "removecomment", moderator: "newlyaddedmod" }),
        expect.objectContaining({ expiration: expect.any(Date) })
      );

      // 2. Empty/expired modlist cache + full refresh fails -> known Admin (AEO) still alerts without crashing
      const getCurrentSubredditFail = vi.fn().mockRejectedValue(new Error("30s timeout"));
      const getModeratorsUnused = vi.fn();
      await checkModAction(
        {
          id: "ModAction_empty_cache_aeo",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_empty_aeo", title: "Removed Post" },
        } as unknown as ModAction,
        {
          settings: { getAll: vi.fn().mockResolvedValue({ ...baseSettings, webhookURL: "", addModNote: false }) },
          redis: {
            get: vi.fn().mockResolvedValue(undefined),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {
            getCurrentSubreddit: getCurrentSubredditFail,
            getModerators: getModeratorsUnused,
            modMail: { createModInboxConversation },
          },
        } as unknown as TriggerContext
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[modlist] Error refreshing empty or expired modlist cache",
        expect.any(Error)
      );
      expect(getModeratorsUnused).not.toHaveBeenCalled();
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);

      // 3. Empty/expired modlist cache + full refresh fails on a local mod -> skips second full refresh, confirms via single-user lookup
      const getCurrentSubredditOnce = vi.fn().mockRejectedValue(new Error("30s timeout"));
      const getModeratorsLocal = vi.fn().mockReturnValue({
        all: vi.fn().mockResolvedValue([{ username: "localmod" }]),
      });
      await checkModAction(
        {
          id: "ModAction_empty_cache_local",
          action: "removecomment",
          moderator: { name: "localmod" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_empty_local", body: "Comment" },
        } as unknown as ModAction,
        {
          settings: { getAll: vi.fn().mockResolvedValue(baseSettings) },
          redis: {
            get: vi.fn().mockResolvedValue(undefined),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {
            getCurrentSubreddit: getCurrentSubredditOnce,
            getModerators: getModeratorsLocal,
            modMail: { createModInboxConversation },
          },
        } as unknown as TriggerContext
      );
      expect(getCurrentSubredditOnce).toHaveBeenCalledTimes(1);
      expect(getModeratorsLocal).toHaveBeenCalledWith({ subredditName: "testsub", username: "localmod" });
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);

      // 4. addmoderator when full refresh fails AND Redis mods cache is empty -> skips redundant getCurrentSubreddit, fails open if single-user lookup also throws
      const getCurrentSubredditAddMod = vi.fn().mockRejectedValue(new Error("API 500"));
      const getModeratorsErr = vi.fn().mockReturnValue({
        all: vi.fn().mockRejectedValue(new Error("Single lookup 503")),
      });
      await checkModAction(
        {
          id: "ModAction_addmod_double_fail",
          action: "addmoderator",
          moderator: { name: "named_admin" },
          targetUser: { name: "someone" },
          subreddit: { id: "t5_testsub", name: "testsub" },
        } as unknown as ModAction,
        {
          settings: { getAll: vi.fn().mockResolvedValue({ ...baseSettings, webhookURL: "", addModNote: false }) },
          redis: {
            get: vi.fn().mockResolvedValue(undefined),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {
            getCurrentSubreddit: getCurrentSubredditAddMod,
            getModerators: getModeratorsErr,
            getBannedUsers: vi.fn().mockResolvedValue({ all: vi.fn().mockResolvedValue([]) }),
            modMail: { createModInboxConversation },
          },
        } as unknown as TriggerContext
      );
      expect(getCurrentSubredditAddMod).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        "[action] Error verifying moderator status for u/named_admin via single-user lookup",
        expect.any(Error)
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(2);

      // 5. Empty/expired modlist cache + full refresh succeeds for a named Admin -> does not trigger a redundant second refresh
      const getCurrentSubredditOk = vi.fn().mockResolvedValue({
        name: "testsub",
        getModerators: vi.fn().mockReturnValue((async function* () { yield { username: "localmod" }; })()),
      });
      await checkModAction(
        {
          id: "ModAction_empty_cache_named_admin",
          action: "removelink",
          moderator: { name: "spez" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_spez_post", title: "Post" },
        } as unknown as ModAction,
        {
          settings: { getAll: vi.fn().mockResolvedValue({ ...baseSettings, webhookURL: "", addModNote: false }) },
          redis: {
            get: vi.fn().mockResolvedValue(undefined),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {
            getCurrentSubreddit: getCurrentSubredditOk,
            modMail: { createModInboxConversation },
          },
        } as unknown as TriggerContext
      );
      expect(getCurrentSubredditOk).toHaveBeenCalledTimes(1);
      expect(createModInboxConversation).toHaveBeenCalledTimes(3);

      errorSpy.mockRestore();
    });

    it("tracks all-time Admin content removal counts per user, handles reversals, and formats badges across channels", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const zsets = new Map<string, Map<string, number>>();
      const zAdd = vi.fn().mockImplementation(async (key: string, ...members: Array<{ member: string; score: number }>) => {
        let set = zsets.get(key);
        if (!set) {
          set = new Map();
          zsets.set(key, set);
        }
        let added = 0;
        for (const m of members) {
          if (!set.has(m.member)) added++;
          set.set(m.member, m.score);
        }
        return added;
      });
      const zRem = vi.fn().mockImplementation(async (key: string, members: string[]) => {
        const set = zsets.get(key);
        if (!set) return 0;
        let removed = 0;
        for (const m of members) {
          if (set.delete(m)) removed++;
        }
        return removed;
      });
      const zCard = vi.fn().mockImplementation(async (key: string) => zsets.get(key)?.size ?? 0);

      const store = new Map<string, string>([["mods", "localmod"]]);
      const createModInboxConversation = vi.fn().mockResolvedValue("conv_count");
      const reply = vi.fn().mockResolvedValue({});
      const fetchMock = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
      vi.stubGlobal("fetch", fetchMock);

      let isBanned = false;
      const mockContext = {
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL: "https://hooks.slack.com/services/T1/B1/X, https://discord.com/api/webhooks/1/a",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => store.get(key)),
          set: vi.fn().mockImplementation(async (key: string, value: string, opts?: { nx?: boolean }) => {
            if (opts?.nx && store.has(key)) return undefined;
            store.set(key, value);
            return "OK";
          }),
          zAdd,
          zRem,
          zCard,
        },
        reddit: {
          getBannedUsers: vi.fn().mockImplementation(async () => ({
            all: vi.fn().mockResolvedValue(isBanned ? [{ username: "repeatuser" }] : []),
          })),
          modMail: { createModInboxConversation, reply },
        },
      } as unknown as TriggerContext;

      // 1. 1st removal -> recorded in admin_removals:repeatuser, count = 1 -> omitted from notifications
      await checkModAction(
        {
          id: "ModAction_cnt_1",
          action: "removecomment",
          actionedAt: new Date("2026-11-26T10:00:00.000Z"),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_cnt1", body: "First bad comment" },
          targetUser: { name: "RepeatUser" },
        } as unknown as ModAction,
        mockContext
      );
      expect(zAdd).toHaveBeenCalledWith("admin_removals:repeatuser", {
        member: "t1_cnt1",
        score: new Date("2026-11-26T10:00:00.000Z").getTime(),
      });
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).toContain("* **Target User:** u/RepeatUser\n");
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).not.toContain("Admin removal");

      // 2. 2nd removal (different casing, not banned) -> count = 2 -> "(2 Admin removals)" across Modmail, Slack, Discord
      fetchMock.mockClear();
      await checkModAction(
        {
          id: "ModAction_cnt_2",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_cnt2", title: "Second bad post" },
          targetUser: { name: "repeatuser" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation.mock.calls[1][0].bodyMarkdown).toContain(
        "* **Target User:** u/repeatuser (2 Admin removals)"
      );
      const slackBody2 = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(slackBody2.attachments[0].blocks[0].elements[0].text).toContain(
        "*Target User:* <https://www.reddit.com/user/repeatuser|u/repeatuser> (2 Admin removals)"
      );
      const discordBody2 = JSON.parse(fetchMock.mock.calls[1][1].body as string);
      expect(discordBody2.embeds[0].fields).toContainEqual({
        name: "Target User",
        value: "[u/repeatuser](https://www.reddit.com/user/repeatuser) (2 Admin removals)",
      });

      // 3. Duplicate removal on same t3_cnt2 -> deduplicated in sorted set, stays at 2
      await checkModAction(
        {
          id: "ModAction_cnt_2_dup",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_cnt2", title: "Second bad post" },
          targetUser: { name: "repeatuser" },
        } as unknown as ModAction,
        mockContext
      );
      expect(zsets.get("admin_removals:repeatuser")?.size).toBe(2);

      // 4. 3rd removal when user IS banned -> "(Banned in r/testsub, 3 Admin removals)" across all channels
      isBanned = true;
      fetchMock.mockClear();
      await checkModAction(
        {
          id: "ModAction_cnt_3",
          action: "spamcomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_cnt3", body: "Third bad comment" },
          targetUser: { name: "repeatuser" },
        } as unknown as ModAction,
        mockContext
      );
      expect(createModInboxConversation.mock.calls[2][0].bodyMarkdown).toContain(
        "* **Target User:** u/repeatuser (Banned in r/testsub, 3 Admin removals)"
      );
      const slackBody3 = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(slackBody3.attachments[0].blocks[0].elements[0].text).toContain(
        "*Target User:* <https://www.reddit.com/user/repeatuser|u/repeatuser> (Banned in r/testsub, 3 Admin removals)"
      );
      expect(slackBody3.attachments[0].blocks[0].elements[0].text).toContain("*Comment:* Third bad comment");
      const discordBody3 = JSON.parse(fetchMock.mock.calls[1][1].body as string);
      expect(discordBody3.embeds[0].fields).toContainEqual({
        name: "Target User",
        value: "[u/repeatuser](https://www.reddit.com/user/repeatuser) (Banned in r/testsub, 3 Admin removals)",
      });
      expect(discordBody3.embeds[0].fields).toContainEqual({
        name: "Comment",
        value: "Third bad comment",
      });

      // 5. Reversal (approvecomment on t1_cnt3) -> zRem subtracts to 2, logs removal, shows 2 Admin removals
      reply.mockClear();
      await checkModAction(
        {
          id: "ModAction_cnt_rev1",
          action: "approvecomment",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_cnt3", body: "Restored comment" },
          targetUser: { name: "repeatuser" },
        } as unknown as ModAction,
        mockContext
      );
      expect(logSpy).toHaveBeenCalledWith(
        "[cache] Removed reversed Admin removal t1_cnt3 from admin_removals:repeatuser"
      );
      expect(reply.mock.calls[0][0].body).toContain(
        "* **Target User:** u/repeatuser (Banned in r/testsub, 2 Admin removals)"
      );

      // 6. Second reversal (approvelink on t3_cnt2) -> drops to 1 -> count omitted, keeps Banned badge
      reply.mockClear();
      await checkModAction(
        {
          id: "ModAction_cnt_rev2",
          action: "approvelink",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_cnt2", title: "Restored post" },
          targetUser: { name: "repeatuser" },
        } as unknown as ModAction,
        mockContext
      );
      expect(reply.mock.calls[0][0].body).toContain(
        "* **Target User:** u/repeatuser (Banned in r/testsub)\n"
      );
      expect(reply.mock.calls[0][0].body).not.toContain("Admin removals");

      // 7. Reversal on an untracked item -> zRem returns 0, no removal log
      logSpy.mockClear();
      await checkModAction(
        {
          id: "ModAction_cnt_rev_untracked",
          action: "approvecomment",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_untracked", body: "Old restored comment" },
          targetUser: { name: "repeatuser" },
        } as unknown as ModAction,
        mockContext
      );
      expect(logSpy).not.toHaveBeenCalledWith(expect.stringContaining("Removed reversed Admin removal"));

      // 8. Non-content action (lock) & ignored users (AutoModerator, [deleted]) -> skip Redis sorted set ops
      zAdd.mockClear();
      zRem.mockClear();
      zCard.mockClear();
      await checkModAction(
        {
          id: "ModAction_cnt_lock",
          action: "lock",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_lock_cnt", title: "Locked" },
          targetUser: { name: "repeatuser" },
        } as unknown as ModAction,
        mockContext
      );
      await checkModAction(
        {
          id: "ModAction_cnt_automod",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_automod_cnt", body: "AutoMod" },
          targetUser: { name: "AutoModerator" },
        } as unknown as ModAction,
        mockContext
      );
      const getBannedUsersMock = mockContext.reddit.getBannedUsers as ReturnType<typeof vi.fn>;
      getBannedUsersMock.mockClear();
      fetchMock.mockClear();
      const modmailCallsBeforeDeleted = createModInboxConversation.mock.calls.length;
      await checkModAction(
        {
          id: "ModAction_cnt_deleted",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_del_cnt", body: "Deleted" },
          targetUser: { name: "[deleted]" },
        } as unknown as ModAction,
        mockContext
      );
      expect(getBannedUsersMock).not.toHaveBeenCalled();
      expect(zAdd).not.toHaveBeenCalled();
      expect(createModInboxConversation.mock.calls[modmailCallsBeforeDeleted][0].bodyMarkdown).toContain(
        "* **Target User:** [deleted]\n"
      );
      const slackDeletedBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(slackDeletedBody.attachments[0].blocks[0].elements[0].text).toContain("*Target User:* [deleted]\n");
      expect(slackDeletedBody.attachments[0].blocks[0].elements[0].text).not.toContain("/user/[deleted]");
      const discordDeletedBody = JSON.parse(fetchMock.mock.calls[1][1].body as string);
      expect(discordDeletedBody.embeds[0].fields).toContainEqual({
        name: "Target User",
        value: "[deleted]",
      });
      expect(zRem).not.toHaveBeenCalled();
      expect(zCard).not.toHaveBeenCalled();

      // 9. Redis error on zAdd -> logs error gracefully and still sends Modmail
      const errContext = {
        ...mockContext,
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          ...mockContext.redis,
          zAdd: vi.fn().mockRejectedValue(new Error("RESOURCE_EXHAUSTED")),
        },
      } as unknown as TriggerContext;

      const prevCalls = createModInboxConversation.mock.calls.length;
      await checkModAction(
        {
          id: "ModAction_cnt_redis_err",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_cnt_err", body: "Test" },
          targetUser: { name: "erruser" },
        } as unknown as ModAction,
        errContext
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[cache] Error updating Admin removal count for admin_removals:erruser",
        expect.any(Error)
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(prevCalls + 1);

      logSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("protects moderator removals on Admin approval, suppresses [ Redacted ] echoes, caches modaction for 90 days, and handles errors", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
      } as Response);
      const createModInboxConversation = vi.fn().mockResolvedValue("conv_protect");
      const remove = vi.fn().mockResolvedValue(undefined);
      const store = new Map<string, string>([["mods", "localmod"]]);
      const expirations = new Map<string, Date>();

      const redisGet = vi.fn().mockImplementation(async (key: string) => store.get(key));
      const redisSet = vi.fn().mockImplementation(async (key: string, val: string, opts?: { nx?: boolean; expiration?: Date }) => {
        if (opts?.nx && store.has(key)) return undefined;
        store.set(key, val);
        if (opts?.expiration) expirations.set(key, opts.expiration);
        return "OK";
      });
      const redisDel = vi.fn().mockImplementation(async (...keys: string[]) => {
        for (const key of keys) store.delete(key);
      });

      const currentSettings = {
        sendModmail: true,
        modmailNotification: false,
        archiveModmail: false,
        webhookURL: "https://hooks.slack.com/services/T/B/X, https://discord.com/api/webhooks/1/a",
        excludeContext: false,
        addModNote: false,
        protectModRemovals: true,
      };

      const mockContext = {
        settings: { getAll: vi.fn().mockImplementation(async () => ({ ...currentSettings })) },
        redis: {
          get: redisGet,
          set: redisSet,
          del: redisDel,
          zAdd: vi.fn().mockResolvedValue(1),
          zRem: vi.fn().mockResolvedValue(0),
          zCard: vi.fn().mockResolvedValue(0),
        },
        reddit: {
          remove,
          getBannedUsers: vi.fn().mockResolvedValue({ all: vi.fn().mockResolvedValue([]) }),
          modMail: { createModInboxConversation, reply: vi.fn().mockResolvedValue(undefined) },
        },
      } as unknown as TriggerContext;

      const t0 = Date.now();

      // 1. Local mod removes comment -> cached in modaction:* with ~90-day TTL
      await checkModAction(
        {
          action: "removecomment",
          actionedAt: new Date(t0),
          moderator: { name: "localmod" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot1", body: "Rule-breaking comment" },
        } as unknown as ModAction,
        mockContext
      );
      const modActionExp = expirations.get("modaction:t1_prot1");
      expect(modActionExp).toBeDefined();
      const ttlDays = (modActionExp!.getTime() - t0) / (1000 * 60 * 60 * 24);
      expect(ttlDays).toBeGreaterThan(89);
      expect(ttlDays).toBeLessThan(91);

      // 2. Admin approves that comment -> re-removed (isSpam=false), marker set, all 3 channels annotated
      await checkModAction(
        {
          id: "ModAction_prot_app1",
          action: "approvecomment",
          actionedAt: new Date(t0 + 5000),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot1", body: "Rule-breaking comment", permalink: "/r/testsub/comments/a/b/prot1/" },
          targetUser: { name: "someuser" },
        } as unknown as ModAction,
        mockContext
      );
      expect(remove).toHaveBeenCalledWith("t1_prot1", false);
      expect(store.get("app_reremove:t1_prot1")).toBe("1");
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).toContain(
        "* **Action:** `approvecomment` (Previously removed by u/localmod; re-removed by Admin Tattler)"
      );
      const slackBody = JSON.parse(fetchSpy.mock.calls[0][1]?.body as string);
      expect(slackBody.attachments[0].blocks[0].elements[0].text).toContain(
        "*Action:* `approvecomment` (Previously removed by u/localmod; re-removed by Admin Tattler)"
      );
      const discordBody = JSON.parse(fetchSpy.mock.calls[1][1]?.body as string);
      expect(discordBody.embeds[0].fields[0].value).toBe(
        "`approvecomment` (Previously removed by u/localmod; re-removed by Admin Tattler)"
      );

      // 3. Duplicate follow-up removecomment echoes attributed to "[ Redacted ]" -> both suppressed while marker stays active for TTL
      createModInboxConversation.mockClear();
      await checkModAction(
        {
          id: "ModAction_prot_echo1",
          action: "removecomment",
          actionedAt: new Date(t0 + 6000),
          moderator: { name: "[ Redacted ]" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot1", body: "Rule-breaking comment" },
        } as unknown as ModAction,
        mockContext
      );
      await checkModAction(
        {
          id: "ModAction_prot_echo2",
          action: "removecomment",
          actionedAt: new Date(t0 + 18000),
          moderator: { name: "[ Redacted ]" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot1", body: "Rule-breaking comment" },
        } as unknown as ModAction,
        mockContext
      );
      expect(store.has("app_reremove:t1_prot1")).toBe(true);
      expect(createModInboxConversation).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        "[action] Ignored self-initiated re-removal on t1_prot1 (attributed to [ Redacted ])"
      );

      // Echo guard fails open on redis.get error
      redisGet.mockImplementationOnce(async () => "localmod").mockRejectedValueOnce(new Error("marker get failed"));
      await checkModAction(
        {
          id: "ModAction_prot_marker_get_err",
          action: "removecomment",
          actionedAt: new Date(t0 + 8000),
          moderator: { name: "[ Redacted ]" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot_geterr", body: "Comment" },
        } as unknown as ModAction,
        mockContext
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[action] Error checking re-removal marker app_reremove:t1_prot_geterr",
        expect.any(Error)
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);

      // 4. AutoModerator spamlink + Admin approvelink in protect-only mode -> re-removes with isSpam=true
      await checkModAction(
        {
          action: "spamlink",
          actionedAt: new Date(t0),
          moderator: { name: "AutoModerator" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_prot_spam", title: "Spam Post" },
        } as unknown as ModAction,
        mockContext
      );
      currentSettings.sendModmail = false;
      currentSettings.webhookURL = "";
      remove.mockClear();
      await checkModAction(
        {
          id: "ModAction_prot_spam_app",
          action: "approvelink",
          actionedAt: new Date(t0 + 5000),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_prot_spam", title: "Spam Post" },
        } as unknown as ModAction,
        mockContext
      );
      expect(remove).toHaveBeenCalledWith("t3_prot_spam", true);

      // 5. Does NOT re-remove when prior action was by "reddit" or was an approval;
      //    subsequent "reddit" removal does NOT overwrite an existing AutoModerator removal
      currentSettings.sendModmail = true;
      await checkModAction(
        {
          action: "removecomment",
          actionedAt: new Date(t0),
          moderator: { name: "AutoModerator" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot_am_then_reddit", body: "AutoMod removed" },
        } as unknown as ModAction,
        mockContext
      );
      await checkModAction(
        {
          action: "removecomment",
          actionedAt: new Date(t0 + 1000),
          moderator: { name: "reddit" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot_am_then_reddit", body: "AutoMod removed" },
        } as unknown as ModAction,
        mockContext
      );
      expect(JSON.parse(store.get("modaction:t1_prot_am_then_reddit")!)).toMatchObject({
        action: "removecomment",
        moderator: "AutoModerator",
      });
      remove.mockClear();
      await checkModAction(
        {
          id: "ModAction_prot_am_then_reddit_app",
          action: "approvecomment",
          actionedAt: new Date(t0 + 5000),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot_am_then_reddit", body: "AutoMod removed" },
        } as unknown as ModAction,
        mockContext
      );
      expect(remove).toHaveBeenCalledWith("t1_prot_am_then_reddit", false);

      await checkModAction(
        {
          action: "removecomment",
          actionedAt: new Date(t0),
          moderator: { name: "reddit" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot_reddit", body: "Reddit filtered" },
        } as unknown as ModAction,
        mockContext
      );
      await checkModAction(
        {
          action: "approvecomment",
          actionedAt: new Date(t0),
          moderator: { name: "localmod" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot_modapp", body: "Mod approved" },
        } as unknown as ModAction,
        mockContext
      );
      remove.mockClear();
      await checkModAction(
        {
          id: "ModAction_prot_reddit_app",
          action: "approvecomment",
          actionedAt: new Date(t0 + 5000),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot_reddit", body: "Reddit filtered" },
        } as unknown as ModAction,
        mockContext
      );
      await checkModAction(
        {
          id: "ModAction_prot_modapp_app",
          action: "approvecomment",
          actionedAt: new Date(t0 + 5000),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot_modapp", body: "Mod approved" },
        } as unknown as ModAction,
        mockContext
      );
      expect(remove).not.toHaveBeenCalled();

      // 6. Marker set error still calls remove; remove error logs, omits suffix, and cleans up marker (even if del fails)
      await checkModAction(
        {
          action: "removecomment",
          actionedAt: new Date(t0),
          moderator: { name: "localmod" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot_err", body: "Comment" },
        } as unknown as ModAction,
        mockContext
      );
      const origSetImpl = redisSet.getMockImplementation()!;
      redisSet.mockImplementation(async (key: string, val: string, opts?: { nx?: boolean; expiration?: Date }) => {
        if (key === "app_reremove:t1_prot_err") throw new Error("marker set fail");
        return origSetImpl(key, val, opts);
      });
      remove.mockRejectedValueOnce(new Error("remove API 500"));
      redisDel.mockRejectedValueOnce(new Error("cleanup del fail"));
      createModInboxConversation.mockClear();
      await checkModAction(
        {
          id: "ModAction_prot_err",
          action: "approvecomment",
          actionedAt: new Date(t0 + 5000),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_prot_err", body: "Comment" },
        } as unknown as ModAction,
        mockContext
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[action] Error setting re-removal marker app_reremove:t1_prot_err",
        expect.any(Error)
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[action] Error re-removing t1_prot_err after Admin approvecomment",
        expect.any(Error)
      );
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).toContain(
        "* **Action:** `approvecomment` (Previously removed by u/localmod)"
      );
      expect(createModInboxConversation.mock.calls[0][0].bodyMarkdown).not.toContain(
        "re-removed by Admin Tattler"
      );

      fetchSpy.mockRestore();
      logSpy.mockRestore();
      errorSpy.mockRestore();
    });

    it("logs matching Mod Log details for confirmed Admin actions and handles misses and errors", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const getModerationLog = vi
        .fn()
        // 1. Match by event.id
        .mockReturnValueOnce({
          all: vi.fn().mockResolvedValue([
            {
              id: "ModAction_log_by_id",
              moderatorName: "reddit",
              details: "Sitewide Rule 1.",
              description: "Violence",
              target: { id: "t1_log_id" },
            },
          ]),
        })
        // 2. Empty event.id -> match by target.id, skipping AutoModerator and localmod
        .mockReturnValueOnce({
          all: vi.fn().mockResolvedValue([
            {
              id: "ModAction_automod",
              moderatorName: "AutoModerator",
              details: "automod spam",
              description: "",
              target: { id: "t1_log_target" },
            },
            {
              id: "ModAction_reddit_spam",
              moderatorName: "reddit",
              details: "Confirm spam",
              description: undefined,
              target: { id: "t1_log_target" },
            },
          ]),
        })
        // 3. User-only action (banuser) -> match by target.author
        .mockReturnValueOnce({
          all: vi.fn().mockResolvedValue([
            {
              id: "ModAction_ban_match",
              moderatorName: "Anti-Evil Operations",
              details: undefined,
              description: "Sitewide ban",
              target: { author: "BannedUser" },
            },
          ]),
        })
        // 4. Targetless action with no matching entry -> debug log
        .mockReturnValueOnce({
          all: vi.fn().mockResolvedValue([]),
        })
        // 5. API error -> logs error gracefully
        .mockReturnValueOnce({
          all: vi.fn().mockRejectedValue(new Error("AboutLog failed")),
        });

      const mockContext = {
        appSlug: "admin-tattler",
        settings: {
          getAll: vi.fn().mockResolvedValue({
            sendModmail: true,
            modmailNotification: false,
            archiveModmail: false,
            webhookURL: "",
            excludeContext: false,
            addModNote: false,
          }),
        },
        redis: {
          get: vi.fn().mockImplementation(async (key: string) => (key === "mods" ? "localmod" : undefined)),
          set: vi.fn().mockResolvedValue("OK"),
          zAdd: vi.fn().mockResolvedValue(1),
          zCard: vi.fn().mockResolvedValue(1),
        },
        reddit: {
          getBannedUsers: vi.fn().mockResolvedValue({ all: vi.fn().mockResolvedValue([]) }),
          modMail: { createModInboxConversation: vi.fn().mockResolvedValue("conv_log") },
          getModerationLog,
        },
      } as unknown as TriggerContext;

      // 1. Match by event.id
      await checkModAction(
        {
          id: "ModAction_log_by_id",
          action: "removecomment",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_log_id", body: "Rule 1 comment" },
        } as unknown as ModAction,
        mockContext
      );
      expect(getModerationLog).toHaveBeenNthCalledWith(1, {
        subredditName: "testsub",
        type: "removecomment",
        limit: 10,
      });
      expect(logSpy).toHaveBeenCalledWith(
        '[action] Mod log details for removecomment on t1_log_id: id=ModAction_log_by_id, mod=reddit, details="Sitewide Rule 1.", description="Violence"'
      );

      // 2. Empty event.id -> match by target.id skipping AutoModerator
      await checkModAction(
        {
          action: "spamcomment",
          actionedAt: new Date(1700000000000),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetComment: { id: "t1_log_target", body: "Spammy comment" },
        } as unknown as ModAction,
        mockContext
      );
      expect(logSpy).toHaveBeenCalledWith(
        '[action] Mod log details for spamcomment on t1_log_target: id=ModAction_reddit_spam, mod=reddit, details="Confirm spam", description=""'
      );

      // 3. User-only action -> match by target.author
      await checkModAction(
        {
          action: "banuser",
          actionedAt: new Date(1700000005000),
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetUser: { name: "banneduser" },
        } as unknown as ModAction,
        mockContext
      );
      expect(logSpy).toHaveBeenCalledWith(
        '[action] Mod log details for banuser on banneduser: id=ModAction_ban_match, mod=Anti-Evil Operations, details="", description="Sitewide ban"'
      );

      // 4. Targetless action with no matching entry -> info log
      await checkModAction(
        {
          id: "ModAction_log_miss",
          action: "editsettings",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
        } as unknown as ModAction,
        mockContext
      );
      expect(logSpy).toHaveBeenCalledWith(
        "[action] No matching mod log entry found for editsettings on testsub (checked 0)"
      );

      // 5. API failure -> logs error gracefully
      await checkModAction(
        {
          id: "ModAction_log_err",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: { id: "t3_log_err", title: "Post" },
        } as unknown as ModAction,
        mockContext
      );
      expect(errorSpy).toHaveBeenCalledWith(
        "[action] Error fetching mod log details for removelink on t3_log_err",
        expect.any(Error)
      );

      logSpy.mockRestore();
      errorSpy.mockRestore();
    });
  });

  describe("isRemovedByReddit and isRedactedContent", () => {
    it("matches Reddit removal and redacted placeholders regardless of inner spacing or casing", () => {
      expect(isRemovedByReddit("[ Removed by Reddit ]")).toBe(true);
      expect(isRemovedByReddit("[Removed by Reddit]")).toBe(true);
      expect(isRemovedByReddit(" [removed by reddit] ")).toBe(true);
      expect(
        isRemovedByReddit(
          "[ Removed by Reddit on account of violating the [content policy](https://www.reddit.com/help/contentpolicy). ]"
        )
      ).toBe(true);
      expect(
        isRemovedByReddit("[ Removed by Reddit in response to a copyright notice. ]")
      ).toBe(true);
      expect(
        isRemovedByReddit("[ Removed by Reddit in response to a legal request. ]")
      ).toBe(true);
      expect(isRemovedByReddit("[deleted]")).toBe(false);
      expect(isRemovedByReddit("I got [Removed by Reddit] yesterday")).toBe(false);
      expect(
        isRemovedByReddit(
          "[ Removed by Reddit in response to a copyright notice. ] extra [text]"
        )
      ).toBe(false);
      expect(
        isRemovedByReddit("[ Removed by Reddit on account of violating\nthe content policy. ]")
      ).toBe(false);
      expect(isRemovedByReddit(undefined)).toBe(false);

      expect(isRedactedContent("[Removed by Reddit]")).toBe(true);
      expect(isRedactedContent("[ Removed by Reddit ]")).toBe(true);
      expect(
        isRedactedContent(
          "[ Removed by Reddit on account of violating the [content policy](https://www.reddit.com/help/contentpolicy). ]"
        )
      ).toBe(true);
      expect(isRedactedContent("[deleted]")).toBe(true);
      expect(isRedactedContent("[ removed ]")).toBe(true);
      expect(isRedactedContent("Normal comment text")).toBe(false);
      expect(isRedactedContent("")).toBe(false);
      expect(isRedactedContent(undefined)).toBe(false);
    });

    it("prevents PostUpdate overwrite and restores cached body on long-form Reddit removal notice", async () => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      const policyNotice =
        "[ Removed by Reddit on account of violating the [content policy](https://www.reddit.com/help/contentpolicy). ]";
      const redisSet = vi.fn().mockResolvedValue("OK");
      const getPostById = vi.fn().mockResolvedValue({
        title: "Original Post Title",
        body: policyNotice,
        url: "https://www.reddit.com/r/testsub/comments/longform/test/",
      });

      // 1. PostUpdate with body-only long-form Reddit notice should NOT overwrite cache
      await cachePost(
        {
          type: "PostUpdate",
          post: {
            id: "t3_longform",
            title: "Original Post Title",
            selftext: policyNotice,
            url: "https://www.reddit.com/r/testsub/comments/longform/test/",
            deleted: false,
          },
        } as unknown as PostUpdate,
        {
          redis: { set: redisSet },
          reddit: { getPostById },
        } as unknown as TriggerContext
      );
      expect(getPostById).toHaveBeenCalledWith("t3_longform");
      expect(redisSet).not.toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalledWith(
        `[cache] [PostUpdate] Skipped caching t3_longform: body=${policyNotice}`
      );

      // 2. checkModAction restores both cached title and cached body when selftext is long-form notice
      const createModInboxConversation = vi.fn().mockResolvedValue("conv_longform");
      await checkModAction(
        {
          id: "ModAction_longform_1",
          action: "removelink",
          moderator: { name: "Anti-Evil Operations" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: {
            id: "t3_longform",
            permalink: "/r/testsub/comments/longform/test/",
            title: "[ Removed by Reddit ]",
            selftext: policyNotice,
            createdAt: Date.now() - 60_000,
          },
        } as unknown as ModAction,
        {
          settings: {
            getAll: vi.fn().mockResolvedValue({
              sendModmail: true,
              modmailNotification: false,
              archiveModmail: false,
              webhookURL: "",
              excludeContext: false,
              addModNote: false,
            }),
          },
          redis: {
            get: vi.fn().mockImplementation(async (key: string) => {
              if (key === "mods") return "localmod";
              if (key === "t3_longform") {
                return JSON.stringify({
                  title: "Original Post Title",
                  body: "Original post body text",
                  url: "https://www.reddit.com/r/testsub/comments/longform/test/",
                });
              }
              return undefined;
            }),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {
            modMail: { createModInboxConversation },
          },
        } as unknown as TriggerContext
      );
      expect(createModInboxConversation).toHaveBeenCalledTimes(1);
      const bodyMarkdown = createModInboxConversation.mock.calls[0][0].bodyMarkdown as string;
      expect(bodyMarkdown).toContain("* **Title (Cached):** Original Post Title");
      expect(bodyMarkdown).toContain("* **Body (Cached):**\n  > Original post body text");

      // 3. checkModAction restores cached body on body-only long-form redaction (title intact)
      const createModInboxConversation2 = vi.fn().mockResolvedValue("conv_longform_2");
      await checkModAction(
        {
          id: "ModAction_longform_2",
          action: "removelink",
          moderator: { name: "Reddit Legal" },
          subreddit: { id: "t5_testsub", name: "testsub" },
          targetPost: {
            id: "t3_longform2",
            permalink: "/r/testsub/comments/longform2/test/",
            title: "Intact Post Title",
            selftext: "[ Removed by Reddit in response to a copyright notice. ]",
            createdAt: Date.now() - 60_000,
          },
        } as unknown as ModAction,
        {
          settings: {
            getAll: vi.fn().mockResolvedValue({
              sendModmail: true,
              modmailNotification: false,
              archiveModmail: false,
              webhookURL: "",
              excludeContext: false,
              addModNote: false,
            }),
          },
          redis: {
            get: vi.fn().mockImplementation(async (key: string) => {
              if (key === "mods") return "localmod";
              if (key === "t3_longform2") {
                return JSON.stringify({
                  title: "Intact Post Title",
                  body: "Original copyrighted body",
                  url: "https://www.reddit.com/r/testsub/comments/longform2/test/",
                });
              }
              return undefined;
            }),
            set: vi.fn().mockResolvedValue("OK"),
          },
          reddit: {
            modMail: { createModInboxConversation: createModInboxConversation2 },
          },
        } as unknown as TriggerContext
      );
      expect(createModInboxConversation2).toHaveBeenCalledTimes(1);
      const bodyMarkdown2 = createModInboxConversation2.mock.calls[0][0].bodyMarkdown as string;
      expect(bodyMarkdown2).toContain("* **Title:** Intact Post Title");
      expect(bodyMarkdown2).toContain("* **Body (Cached):**\n  > Original copyrighted body");

      logSpy.mockRestore();
    });
  });

  describe("formatPriorModAction", () => {
    it("formats removal, spam, approval, and fallback actions for mods, AutoModerator, and reddit", () => {
      expect(formatPriorModAction({ action: "removecomment", moderator: "AutoModerator" })).toBe(
        "Previously removed by u/AutoModerator"
      );
      expect(formatPriorModAction({ action: "removelink", moderator: "reddit" })).toBe(
        "Previously removed by reddit"
      );
      expect(formatPriorModAction({ action: "spamcomment", moderator: "localmod" })).toBe(
        "Previously marked as spam by u/localmod"
      );
      expect(formatPriorModAction({ action: "spamlink", moderator: "localmod" })).toBe(
        "Previously marked as spam by u/localmod"
      );
      expect(formatPriorModAction({ action: "approvecomment", moderator: "localmod" })).toBe(
        "Previously approved by u/localmod"
      );
      expect(formatPriorModAction({ action: "approvelink", moderator: "localmod" })).toBe(
        "Previously approved by u/localmod"
      );
      expect(formatPriorModAction({ action: "lock", moderator: "localmod" })).toBe(
        "Previously actioned (lock) by u/localmod"
      );
    });
  });

  describe("formatRemovedFallback", () => {
    it("formats fallback for submissions older than 30 days", () => {
      const oldTime = Date.now() - 45 * 24 * 60 * 60 * 1000;
      const expectedDate = new Date(oldTime).toLocaleDateString("fr-CA");
      expect(formatRemovedFallback(oldTime)).toBe(
        `[ Removed by Reddit ] (Submitted ${expectedDate}, exceeds 30-day cache)`
      );
    });

    it("formats fallback for submissions within 30 days", () => {
      const recentTime = Date.now() - 5 * 24 * 60 * 60 * 1000;
      const expectedDate = new Date(recentTime).toLocaleDateString("fr-CA");
      expect(formatRemovedFallback(recentTime)).toBe(
        `[ Removed by Reddit ] (Submitted ${expectedDate}, not cached)`
      );
    });

    it("formats fallback when createdAt is undefined", () => {
      expect(formatRemovedFallback(undefined)).toBe("[ Removed by Reddit ] (Not cached)");
      expect(formatRemovedFallback(undefined, true)).toBe("[ Removed by Reddit ] (Redacted before caching)");
    });

    it("formats fallback when content was redacted before caching", () => {
      const recentTime = Date.now() - 5 * 24 * 60 * 60 * 1000;
      const expectedDate = new Date(recentTime).toLocaleDateString("fr-CA");
      expect(formatRemovedFallback(recentTime, true)).toBe(
        `[ Removed by Reddit ] (Submitted ${expectedDate}, redacted before caching)`
      );
    });
  });
});
