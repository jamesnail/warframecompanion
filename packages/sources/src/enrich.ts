import { z } from 'zod'

import type { Item, ItemCategory } from '@provenance/core'

import { slug } from './slug'

/**
 * Item metadata from WFCD's `warframe-items` project.
 *
 * The drop tables give us names and probabilities and nothing else, so before this every
 * category was inferred from a regex over the name. That left 52% of the catalogue in
 * "Other", never populated `masteryReq`, `parts` or `imageName` at all, and defaulted
 * `tradable` to false for everything. A filter UI built on that would be filtering on
 * guesses.
 *
 * Fetched as JSON at build time rather than taken as a dependency. `@wfcd/items` unpacks to
 * 101 MB, which every CI run and every `pnpm install` would pay for; the per-category files
 * are ~36 MB and we only read a subset of the fields. It also keeps this consistent with how
 * the drop data itself is sourced, through the same retried, Zod-validated fetch path.
 */

/**
 * The category files to read, and what each one means in our vocabulary.
 *
 * `All.json` is deliberately absent — it is 62 MB and duplicates every one of these. `Node`
 * and `Enemy` are absent because they describe places and creatures, not items. `Relics` is
 * absent because relics are modelled from the drop data itself, where the reward tables and
 * refinement states live.
 */
export const WFCD_FILES: ReadonlyArray<{ file: string; category: ItemCategory }> = [
  { file: 'Warframes', category: 'Warframe' },
  { file: 'Primary', category: 'Primary' },
  { file: 'Secondary', category: 'Secondary' },
  { file: 'Melee', category: 'Melee' },
  { file: 'Archwing', category: 'Archwing' },
  { file: 'Arch-Gun', category: 'Archwing' },
  { file: 'Arch-Melee', category: 'Archwing' },
  { file: 'Sentinels', category: 'Companion' },
  { file: 'SentinelWeapons', category: 'Companion' },
  { file: 'Pets', category: 'Companion' },
  { file: 'Mods', category: 'Mod' },
  { file: 'Arcanes', category: 'Arcane' },
  { file: 'Resources', category: 'Resource' },
  { file: 'Fish', category: 'Resource' },
  { file: 'Skins', category: 'Cosmetic' },
  { file: 'Glyphs', category: 'Cosmetic' },
  { file: 'Sigils', category: 'Cosmetic' },
  { file: 'Gear', category: 'Other' },
  { file: 'Quests', category: 'Other' },
  { file: 'Railjack', category: 'Other' },
  { file: 'Misc', category: 'Other' },
] as const

/**
 * Only the fields we actually read. Everything else in these files — damage curves, patch
 * logs, wiki URLs — is ignored, so the schema stays permissive about the rest rather than
 * failing the build when WFCD adds a field.
 */
export const RawWfcdComponent = z.object({
  name: z.string(),
  uniqueName: z.string().optional(),
  itemCount: z.number().int().positive().optional(),
  tradable: z.boolean().optional(),
  imageName: z.string().optional(),
})

export const RawWfcdItem = z.object({
  name: z.string(),
  uniqueName: z.string().optional(),
  type: z.string().optional(),
  masteryReq: z.number().int().min(0).max(30).optional(),
  tradable: z.boolean().optional(),
  imageName: z.string().optional(),
  components: z.array(RawWfcdComponent).optional(),
  /** Riven disposition as the game draws it, 1-5 dots. Weapons only. */
  disposition: z.number().int().min(1).max(5).optional(),
  /** The multiplier the game actually applies, 0.5-1.55. Its presence is what marks an
   *  entry as a weapon that can take a riven at all. */
  omegaAttenuation: z.number().optional(),
})
export type RawWfcdItem = z.infer<typeof RawWfcdItem>

/**
 * One entry of WFCD's `Components.json`, the catalogue that parts now live in.
 *
 * Since September 2026 an item's `components` array no longer describes each part. It holds
 * a bare reference, `{ uniqueName, itemCount }`, and the name, image and tradable flag are
 * in this separate file, once per part instead of once per item that uses it.
 */
export const RawWfcdCatalogEntry = z.object({
  uniqueName: z.string(),
  name: z.string(),
  tradable: z.boolean().optional(),
  imageName: z.string().optional(),
})
export type RawWfcdCatalogEntry = z.infer<typeof RawWfcdCatalogEntry>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Turn the bare component references back into the described components the rest of this
 * module reads, before the files are validated.
 *
 * A reference to a part resolves through the catalogue. A reference to a shared build
 * ingredient (Orokin Cell, Neurodes) is not in the catalogue, because the ingredient is an
 * item in its own right; it resolves to that item's name in whichever file carries it.
 *
 * Anything the reference states itself wins, so a file still in the old described form
 * passes through unchanged. A reference that resolves nowhere is left bare on purpose: it
 * then fails validation and stops the build, rather than quietly dropping a part from a set
 * (DESIGN.md hazard 1).
 */
export function expandComponentRefs(
  files: readonly unknown[],
  catalog: readonly RawWfcdCatalogEntry[],
): unknown[] {
  const described = new Map<string, Record<string, unknown>>()
  for (const file of files) {
    if (!Array.isArray(file)) continue
    for (const row of file as unknown[]) {
      if (!isRecord(row)) continue
      const { uniqueName, name } = row
      if (typeof uniqueName === 'string' && typeof name === 'string' && !described.has(uniqueName)) {
        described.set(uniqueName, { name })
      }
    }
  }
  // The catalogue is written last so that it wins over a same-keyed top-level item.
  for (const entry of catalog) described.set(entry.uniqueName, entry)

  const expand = (component: unknown): unknown => {
    if (!isRecord(component) || typeof component.uniqueName !== 'string') return component
    const known = described.get(component.uniqueName)
    return known === undefined ? component : { ...known, ...component }
  }

  return files.map((file) =>
    Array.isArray(file)
      ? (file as unknown[]).map((row) =>
          isRecord(row) && Array.isArray(row.components)
            ? { ...row, components: (row.components as unknown[]).map(expand) }
            : row,
        )
      : file,
  )
}

export interface Enrichment {
  category: ItemCategory
  uniqueName?: string
  imageName?: string
  tradable?: boolean
  masteryReq?: number
  parts?: { itemId: string; count: number }[]
}

/**
 * Some Misc entries are more precisely described by their own `type` than by the file they
 * live in — Misc holds Archon shards and conservation tags next to genuine resources.
 */
const TYPE_OVERRIDES: Record<string, ItemCategory> = {
  Resource: 'Resource',
  'Fish Part': 'Resource',
  Captura: 'Cosmetic',
}

/**
 * A WFCD name can carry a UI sprite token: "<Shard_blue_simple> Azure Archon Shard". The
 * drop tables use the bare name, so both spellings are indexed.
 */
function stripSpriteToken(name: string): string {
  return name.replace(/^<[^>]*>\s*/, '').trim()
}

/** A component is a PART of its parent only if it is one of the parent's recipes. Shared
 *  build ingredients — Orokin Cell, Neurodes — live in the same array but are their own
 *  items, and prefixing them would invent "Braton Prime Orokin Cell". */
function isPartOfParent(component: z.infer<typeof RawWfcdComponent>): boolean {
  return component.uniqueName?.includes('/Recipes/') === true
}

function partCategory(partName: string): ItemCategory {
  return /blueprint$/i.test(partName.trim()) ? 'Blueprint' : 'Component'
}

/**
 * Build the lookup from item id to metadata.
 *
 * Both top-level items and their parts are indexed. Parts matter because the drop tables
 * are mostly parts: upstream says "Braton Prime Barrel" where WFCD nests a component called
 * simply "Barrel" under "Braton Prime", so the composite name is what has to be indexed.
 *
 * First writer wins, and the file order above is therefore meaningful: a name appearing in
 * two files keeps the more specific category.
 */
export function buildEnrichmentIndex(
  files: ReadonlyArray<{ file: string; category: ItemCategory; rows: RawWfcdItem[] }>,
): Map<string, Enrichment> {
  const index = new Map<string, Enrichment>()
  const put = (key: string, value: Enrichment): void => {
    if (key !== '' && !index.has(key)) index.set(key, value)
  }

  for (const { category, rows } of files) {
    for (const row of rows) {
      const clean = stripSpriteToken(row.name)
      const resolved = (row.type === undefined ? undefined : TYPE_OVERRIDES[row.type]) ?? category

      const recipeParts = (row.components ?? []).filter(isPartOfParent)
      const parts = recipeParts.map((part) => ({
        itemId: slug(`${clean} ${part.name}`),
        count: part.itemCount ?? 1,
      }))

      const self: Enrichment = {
        category: resolved,
        ...(row.uniqueName === undefined ? {} : { uniqueName: row.uniqueName }),
        ...(row.imageName === undefined ? {} : { imageName: row.imageName }),
        ...(row.tradable === undefined ? {} : { tradable: row.tradable }),
        ...(row.masteryReq === undefined ? {} : { masteryReq: row.masteryReq }),
        ...(parts.length === 0 ? {} : { parts }),
      }

      put(slug(row.name), self)
      put(slug(clean), self)

      for (const part of recipeParts) {
        put(slug(`${clean} ${part.name}`), {
          category: partCategory(part.name),
          ...(part.uniqueName === undefined ? {} : { uniqueName: part.uniqueName }),
          ...(part.imageName === undefined ? {} : { imageName: part.imageName }),
          ...(part.tradable === undefined ? {} : { tradable: part.tradable }),
        })
      }
    }
  }

  return index
}

/**
 * The name spellings to try, in order of preference.
 *
 * Two upstream habits stop an exact match, and both are cheap to undo. Warframe augment
 * mods are listed as "Abating Link (Trinity)" where the mod itself is just "Abating Link",
 * and part rewards are listed as "Aeolak Barrel Blueprint" where the part is "Aeolak
 * Barrel". Together these two rules took the match rate from 75.5% to 96.4%.
 */
export function nameVariants(name: string): string[] {
  const variants = [name]

  const withoutSuffix = name.replace(/\s*\([^)]*\)\s*$/, '').trim()
  if (withoutSuffix !== name && withoutSuffix !== '') variants.push(withoutSuffix)

  for (const base of [...variants]) {
    const withoutBlueprint = base.replace(/\s+Blueprint$/i, '').trim()
    if (withoutBlueprint !== base && withoutBlueprint !== '') variants.push(withoutBlueprint)
  }

  return variants
}

export function lookupEnrichment(
  name: string,
  index: Map<string, Enrichment>,
): Enrichment | undefined {
  for (const variant of nameVariants(name)) {
    const hit = index.get(slug(variant))
    if (hit !== undefined) return hit
  }
  return undefined
}

export interface EnrichResult {
  items: Item[]
  matched: number
  /** Names that found no metadata. Real ones exist (credit caches, boosters), so this is
   *  reported and budgeted rather than treated as an error. */
  unmatched: string[]
}

/**
 * Apply metadata to the item table.
 *
 * Relics are skipped deliberately. Their category, name and vaulted status are derived from
 * the drop data itself, which knows the current reward tables and refinement states; WFCD's
 * relic entries would only disagree.
 */
export function enrichItems(items: Item[], index: Map<string, Enrichment>): EnrichResult {
  let matched = 0
  const unmatched: string[] = []

  const enriched = items.map((item) => {
    if (item.category === 'Relic') return item

    const hit = lookupEnrichment(item.name, index)
    if (hit === undefined) {
      unmatched.push(item.name)
      return item
    }

    matched++
    return {
      ...item,
      category: hit.category,
      ...(hit.uniqueName === undefined ? {} : { uniqueName: hit.uniqueName }),
      ...(hit.imageName === undefined ? {} : { imageName: hit.imageName }),
      ...(hit.masteryReq === undefined ? {} : { masteryReq: hit.masteryReq }),
      ...(hit.parts === undefined ? {} : { parts: hit.parts }),
      // Only ever raised, never lowered. `tradable` defaults to false in buildItems, and a
      // missing WFCD flag is unknown rather than a denial.
      tradable: hit.tradable ?? item.tradable,
    }
  })

  return { items: enriched, matched, unmatched }
}
