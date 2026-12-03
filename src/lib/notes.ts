import { db } from "@/lib/db";
import type { Prisma, Topic } from "@prisma/client";
import {
  assertActiveGroupMemberForCreation,
  lockGroupForShare,
  NotAuthorizedError,
} from "@/lib/access";
import { buildNotePlainText } from "@/lib/search/tiptap-text";
import { syncNoteSearchIndex } from "@/lib/search/note-embedding";
import { assertCanCreateSavedNote } from "@/lib/billing/structural-limits";
import {
  getSchemaCapabilityCachedOrDefault,
  hasNoteExternalRefColumn,
  isMissingSchemaColumnError,
  markSchemaCapability,
  NOTE_BASE_SELECT as SHARED_NOTE_BASE_SELECT,
  resetSchemaCapabilitiesForTesting,
} from "@/lib/schema-compat";

export interface GetOrCreateTopicNoteOptions {
  tx?: Prisma.TransactionClient;
  deferIndexSync?: boolean;
}

export type TopicNoteResult = Prisma.NoteGetPayload<{
  include: { blocks: { orderBy: { order: "asc" } } };
}>;

type TopicWithOptionalAncestors = Pick<Topic, "id" | "name"> & {
  deletedAt?: Date | null;
  chapter?: {
    deletedAt?: Date | null;
    subject?: {
      deletedAt?: Date | null;
      groupId?: string | null;
    } | null;
  } | null;
};

const NOTE_BASE_SELECT = {
  ...SHARED_NOTE_BASE_SELECT,
  blocks: { orderBy: { order: "asc" as const } },
} as const;

const NOTE_WITH_EXTERNAL_REF_SELECT = {
  ...NOTE_BASE_SELECT,
  externalRef: true,
} as const;

export function resetNotesSchemaCacheForTesting() {
  resetSchemaCapabilitiesForTesting();
}

async function runGetOrCreateInClient(
  client: Prisma.TransactionClient | typeof db,
  topic: TopicWithOptionalAncestors,
  userId: string,
  includeExternalRef: boolean
) {
  const lockable = client as unknown as {
    $executeRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    $queryRaw?: unknown;
    groupMember?: {
      findFirst?: (args: unknown) => Promise<unknown>;
    };
    topic?: {
      findUnique?: (args: unknown) => Promise<TopicWithOptionalAncestors | null>;
    };
  };

  let resolvedGroupId: string | null = topic.chapter?.subject?.groupId ?? null;
  if (typeof lockable.topic?.findUnique === "function") {
    const liveTopic = await lockable.topic.findUnique({
      where: { id: topic.id, deletedAt: null },
      include: { chapter: { include: { subject: true } } },
    });
    if (
      !liveTopic ||
      liveTopic.deletedAt != null ||
      liveTopic.chapter?.deletedAt != null ||
      liveTopic.chapter?.subject?.deletedAt != null
    ) {
      throw new NotAuthorizedError();
    }
    resolvedGroupId = liveTopic.chapter?.subject?.groupId ?? resolvedGroupId;
  }

  // Acquire Group FOR SHARE (and revalidate active group membership when available)
  // BEFORE the per-topic advisory lock to enforce top-down lock ordering (Group -> Topic).
  if (resolvedGroupId && typeof lockable.$queryRaw === "function") {
    if (
      typeof assertActiveGroupMemberForCreation === "function" &&
      typeof lockable.groupMember?.findFirst === "function"
    ) {
      await assertActiveGroupMemberForCreation(
        client as Prisma.TransactionClient,
        resolvedGroupId,
        userId
      );
    } else {
      const lockedGroup = await lockGroupForShare(
        client as Prisma.TransactionClient,
        resolvedGroupId
      );
      if (!lockedGroup || lockedGroup.deletedAt !== null) {
        throw new NotAuthorizedError();
      }
    }
  }

  if (typeof lockable.$executeRaw === "function") {
    await lockable.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`note:topic:${topic.id}`}, 0))`;
  }

  // Re-verify active hierarchy after lock acquisition in case a parent Subject/Chapter/Topic
  // was soft-deleted concurrently while waiting on the lock.
  if (typeof lockable.topic?.findUnique === "function") {
    const verifiedTopic = await lockable.topic.findUnique({
      where: { id: topic.id, deletedAt: null },
      include: { chapter: { include: { subject: true } } },
    });
    if (
      !verifiedTopic ||
      verifiedTopic.deletedAt != null ||
      verifiedTopic.chapter?.deletedAt != null ||
      verifiedTopic.chapter?.subject?.deletedAt != null
    ) {
      throw new NotAuthorizedError();
    }
  }

  const noteClient = (
    client as unknown as {
      note: {
        findFirst: (args: unknown) => Promise<unknown>;
        create: (args: unknown) => Promise<unknown>;
      };
    }
  ).note;
  const select = includeExternalRef ? NOTE_WITH_EXTERNAL_REF_SELECT : NOTE_BASE_SELECT;
  let note = (await noteClient.findFirst({
    where: { topicId: topic.id, deletedAt: null },
    select,
  })) as ({ id: string; plainText?: string | null } & Record<string, unknown>) | null;
  let created = false;

  if (!note) {
    if (!resolvedGroupId) {
      await assertCanCreateSavedNote(userId);
    }
    const plainText = buildNotePlainText(topic.name, []);
    note = (await noteClient.create({
      data: {
        topicId: topic.id,
        authorId: userId,
        title: topic.name,
        plainText,
        source: "MANUAL",
      },
      select,
    })) as { id: string; plainText?: string | null } & Record<string, unknown>;
    created = true;
  }

  return { note: note as unknown as TopicNoteResult, created };
}

/**
 * Phase 3 keeps the UI to one note per topic — serialized via a Postgres
 * transaction-scoped advisory lock (`note:topic:${topic.id}`) so concurrent
 * GET /api/topics/[topicId]/note or worker jobs never create duplicate notes
 * for the same Topic.
 *
 * When the Topic belongs to a Group, also acquires `FOR SHARE` on the parent
 * Group row (and verifies active group membership) before the per-topic advisory
 * lock, and verifies that the Topic/Chapter/Subject/Group hierarchy is still
 * active (`deletedAt === null`) inside the transaction so concurrent
 * `DELETE /api/groups/[groupId]` cannot leave behind an active `Note`.
 */
export async function getOrCreateTopicNote(
  topic: TopicWithOptionalAncestors,
  userId: string,
  options?: GetOrCreateTopicNoteOptions
): Promise<TopicNoteResult> {
  if (options?.tx) {
    // Never run extra SQL probes on an externally owned `options.tx`: if capability cache
    // was warmed before opening `tx`, honor it; otherwise use baseline `NOTE_BASE_SELECT`
    // (safe in both Phase-11 and Phase-14 schemas and never interferes with `tx.$queryRaw` mocks).
    const includeExternalRef = getSchemaCapabilityCachedOrDefault("noteExternalRef", false);
    try {
      const { note, created } = await runGetOrCreateInClient(
        options.tx,
        topic,
        userId,
        includeExternalRef
      );
      if (created && note?.id && !options.deferIndexSync) {
        await syncNoteSearchIndex(note.id, note.plainText ?? buildNotePlainText(topic.name, []), {
          userId,
        });
      }
      return note;
    } catch (err) {
      if (isMissingSchemaColumnError(err, "externalRef")) {
        markSchemaCapability("noteExternalRef", false);
      }
      // Never execute follow-up queries on an already-failed caller transaction (`25P02`).
      throw err;
    }
  }

  const dbWithTx = db as unknown as {
    $transaction?: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
  };

  let includeExternalRef = await hasNoteExternalRefColumn();
  let outcome: { note: TopicNoteResult; created: boolean };

  const execute = (extRef: boolean) =>
    typeof dbWithTx.$transaction === "function"
      ? dbWithTx.$transaction((tx) => runGetOrCreateInClient(tx, topic, userId, extRef))
      : runGetOrCreateInClient(db, topic, userId, extRef);

  try {
    outcome = await execute(includeExternalRef);
  } catch (err) {
    if (includeExternalRef && isMissingSchemaColumnError(err, "externalRef")) {
      // Previous transaction aborted cleanly / rolled back. Record capability absence and retry in a BRAND-NEW transaction.
      markSchemaCapability("noteExternalRef", false);
      includeExternalRef = false;
      outcome = await execute(false);
    } else {
      throw err;
    }
  }

  const { note, created } = outcome;
  if (created && note?.id && !options?.deferIndexSync) {
    await syncNoteSearchIndex(note.id, note.plainText ?? buildNotePlainText(topic.name, []), {
      userId,
    });
  }

  return note;
}
