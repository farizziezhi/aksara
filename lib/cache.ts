import { createHash } from "node:crypto";
import { prisma } from "./db";
import { paperRowToResult } from "./paper-mapper";
import type { PaperResult } from "../types/paper";

const CACHE_TTL_MS =
  (Number(process.env.CACHE_TTL_HOURS) || 24) * 60 * 60 * 1000;

export function hashQuery(query: string): string {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, " ");
  return createHash("sha256").update(normalized).digest("hex");
}

export async function getCachedResult(
  queryHash: string,
): Promise<PaperResult[] | null> {
  const now = new Date();
  const cached = await prisma.cachedQuery.findFirst({
    where: { query_hash: queryHash, expires_at: { gt: now } },
    include: {
      results: {
        orderBy: { rank: "asc" },
        include: {
          paper: { include: { authors: true } },
        },
      },
    },
  });
  if (!cached) return null;

  return cached.results.map((r) => paperRowToResult(r.paper));
}

export async function saveToCache(
  queryHash: string,
  queryRaw: string,
  results: PaperResult[],
): Promise<void> {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CACHE_TTL_MS);

  // Upsert papers in parallel chunks, OUTSIDE the interactive transaction.
  // Sequential upserts inside one transaction exceeded even a 30s timeout
  // (52-92 papers, each with nested authors, against remote Turso), so the
  // transaction rolled back and the cache never stored anything.
  const uniqueResults = [...new Map(results.map((r) => [r.id, r])).values()];
  const CHUNK = 10;
  for (let i = 0; i < uniqueResults.length; i += CHUNK) {
    await Promise.all(
      uniqueResults.slice(i, i + CHUNK).map((r) =>
        prisma.paper.upsert({
          where: { id: r.id },
          create: {
            id: r.id,
            title: r.title,
            abstract: r.abstract,
            year: r.year,
            doi: r.doi,
            pdf_url: r.pdf_url,
            source: r.source,
            citation_count: r.citation_count,
            is_open_access: r.is_open_access,
            authors: {
              create: r.authors.map((name) => ({ name })),
            },
          },
          update: {
            title: r.title,
            abstract: r.abstract,
            year: r.year,
            doi: r.doi,
            pdf_url: r.pdf_url,
            source: r.source,
            citation_count: r.citation_count,
            is_open_access: r.is_open_access,
          },
        }),
      ),
    );
  }

  // Only the query row + rank rows stay in the transaction: a few queries,
  // comfortably inside the timeout.
  await prisma.$transaction(async (tx) => {
    const existing = await tx.cachedQuery.findUnique({
      where: { query_hash: queryHash },
      select: { id: true },
    });
    if (existing) {
      await tx.cachedQueryResult.deleteMany({ where: { query_id: existing.id } });
      await tx.cachedQuery.delete({ where: { id: existing.id } });
    }

    const created = await tx.cachedQuery.create({
      data: {
        query_hash: queryHash,
        query_raw: queryRaw,
        result_count: uniqueResults.length,
        expires_at: expiresAt,
      },
    });

    if (uniqueResults.length) {
      await tx.cachedQueryResult.createMany({
        data: uniqueResults.map((r, i) => ({
          query_id: created.id,
          paper_id: r.id,
          rank: i,
        })),
      });
    }
  }, { timeout: 30000, maxWait: 10000 });
}

export async function pruneExpiredCache(): Promise<number> {
  const result = await prisma.cachedQuery.deleteMany({
    where: { expires_at: { lt: new Date() } },
  });
  return result.count;
}
