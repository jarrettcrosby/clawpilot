import crypto from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  contactIdentityKey,
  contactNameIdentityKey,
  crmSourceHash,
  normalizedCrmIdentityText,
  organizationIdentityKey,
  stableGlobalSuiteCrmId,
  stableSuiteCrmId,
} from '@/lib/crm/stableId'
import { crmDateOnly } from '@/lib/crm/dateOnly.mjs'
import { suiteCrmEmailAddressAttributes } from '@/lib/crm/emailAddressHeaders'
import { crmParticipantEmailCandidatesSql, lateContactGmailAdmissionSql, orderOrdinarySharedGmailContacts, ordinaryGmailArchiveAddress } from '@/lib/crm/participantEligibility'
import { suiteCrmOpportunitySalesStage } from '@/lib/crm/suiteCrmOpportunityStage'
import type { SuiteCrmMeetingProjectionReadback } from '@/lib/crm/suiteCrmClient'
import type { SuiteCrmEmailProjectionReadback, SuiteCrmSharedEmailProjection, SuiteCrmSharedEmailProjectionReadback } from '@/lib/crm/suiteCrmNativeEmailProjection'
import { sharedSuiteCrmEmailScope, suiteCrmEmailAudienceFingerprint } from '@/lib/crm/suiteCrmNativeEmailProjection'
import { nativeEmailPrincipalIsEligible, nativeEmailEffectivePipelinePrincipals } from '@/lib/crm/nativeEmailEligibility'
import { collectNativeEmailRootSourcesWithClient, projectNativeEmailRootReaders } from '@/lib/crm/nativeEmailRootReaders'
import { assertSameRetainedGmailEvidence, retainedGmailMessageEvidence, gmailEvidenceHash, gmailMessageSourceKey,
  type VerifiedGmailMailboxIdentity, type GmailMessageEvidence } from '@/lib/crm/emailIdentity'
import { assertCaseyGmailAdoption, prepareCaseyGmailAdoption, prepareBoundedLegacyGmailAdoption,
  type GmailReviewedHistoricalAdoption } from '@/lib/crm/emailReconciliation'
import { CASEY_FIRST_SEEN_SCOPE, CASEY_RETAINED_SCOPE, assertCaseyFirstSeenEvidence, assertCaseyFirstSeenMailbox,
  assertCaseyFirstSeenPlacement, matchesCaseyPair, type CaseyGmailScope } from '@/lib/crm/caseyGmailReview'
import { ensureGmailSourceWithClient, lockGmailMailboxBindingWithClient } from '@/lib/persistence/crmEmailIdentity'
import {
  DEFAULT_WORKSPACE_CURRENCY_CODE,
  isIso4217CurrencyCode,
  normalizeCurrencyCode,
} from '@/lib/currency'
import type {
  CrmActivityStatus,
  CrmContact,
  CrmCampaign,
  CrmCampaignRecipient,
  CrmEntity,
  CrmInteraction,
  CrmLead,
  CrmMeeting,
  CrmOpportunity,
  CrmOrganization,
  CrmProduct,
  CrmProductCategory,
  CrmRecord,
  CrmSummary,
  SuiteCrmOutboxRecord,
  SuiteCrmInteractionModule,
  SuiteCrmUserIdentityOutboxRecord,
} from '@/lib/crm/types'
import { isPostgresStorageEnabled } from '@/lib/persistence/config'
import { syncPipelineProductDropdownCatalogInPostgres } from '@/lib/persistence/pipeline'
import {
  readDefaultProductPackagingWithClient,
  readProductPackagingProfilesInPostgres,
  upsertProductPackagingProfileWithClient,
  type ProductPackagingProfileInput,
} from '@/lib/persistence/productPackaging'
import {
  readProductChannelStatesInPostgres,
} from '@/lib/persistence/productChannelStates'
import { splitPipelineProductNames } from '@/lib/pipeline/productNames.mjs'
import { normalizePipelineReportingSnapshot } from '@/lib/pipeline/reportingSnapshot.mjs'
import { query, withTransaction } from '@/lib/persistence/postgres'
import { lockCrmNativeEmailAuthorityWithClient } from '@/lib/persistence/crmNativeEmailAuthority'
import { appPublicUrl } from '@/lib/publicUrl'
import { shortLinkUrl } from '@/lib/shortlinks'
import {
  ensurePrimaryWorkspaceOrganization,
  workspaceOrganizationAncestors,
  workspaceOrganizationById,
} from '@/lib/organizations'
import { recordAuditEvent } from '@/lib/auditWriter'
import { requireActiveAppUser } from '@/lib/users'
import { zonedDateTimeToIso } from '@/lib/zonedDateTime'

const ENTITY_TABLE: Record<CrmEntity, string> = {
  organizations: 'crm_organizations',
  contacts: 'crm_contacts',
  products: 'crm_products',
  leads: 'crm_leads',
  opportunities: 'crm_opportunities',
  meetings: 'crm_meetings',
  interactions: 'crm_interactions',
  campaigns: 'crm_campaigns',
}

function activeCrmRecordSql(alias: string) {
  return `COALESCE(lower(${alias}.source_payload->>'archived'), 'false') NOT IN ('true', '1', 'yes')`
}

type CommonStageInput = {
  pipelineId: string
  localId?: string | null
  sourceKey: string
  fieldMode?: 'replace' | 'enrich'
  sourceSheetId?: string | null
  sourceRowNumber?: number | null
  sourcePayload?: Record<string, unknown>
  actorEmail: string
  emitSuiteCrmOutbox?: boolean
}

export type StageOrganizationInput = CommonStageInput & {
  entity: 'organizations'
  identityKeyOverride?: string
  createOnly?: boolean
  fields: {
    parentOrganizationId?: string | null
    parentOrganizationSuiteCrmId?: string | null
    workspaceOrganizationId?: string | null
    workspaceOrganizationReferenceCode?: string | null
    relationshipType?: 'workspace_root' | 'workspace_member' | 'customer'
    priority?: string
    name: string
    accountType?: string
    accountManager?: string
    website?: string
    linkedinUrl?: string
    phone?: string
    email?: string
    emailOptOut?: boolean
    address?: string
    city?: string
    state?: string
    postalCode?: string
    country?: string
    description?: string
  }
}

export type StageContactInput = CommonStageInput & {
  entity: 'contacts'
  /** Explicit gateway creation must never resolve or overwrite an existing identity. */
  createOnly?: boolean
  fields: {
    organizationId?: string | null
    organizationSuiteCrmId?: string | null
    appUserEmail?: string | null
    appUserContactReferenceCode?: string | null
    priority?: string
    firstName?: string
    lastName?: string
    fullName: string
    contactType?: string
    accountManager?: string
    ownerUserReferenceCode?: string | null
    ownerEmail?: string | null
    ownerDisplayName?: string | null
    ownerSuiteCrmUserId?: string | null
    jobTitle?: string
    email?: string
    linkedinUrl?: string
    phoneWork?: string
    phoneMobile?: string
    address?: string
    city?: string
    state?: string
    postalCode?: string
    country?: string
    description?: string
    emailOptOut?: boolean
    pipelineUser?: boolean
  }
  /** Internal conditional gateway updates retain the locked record's owner metadata. */
  preserveOwner?: boolean
}

export type StageProductInput = CommonStageInput & {
  entity: 'products'
  fields: {
    name: string
    sku?: string
    productType?: string
    categoryId?: string | null
    category?: string
    status?: string
    price?: number
    cost?: number
    currency?: string
    url?: string
    description?: string
    active?: boolean
  }
}

export type StageOpportunityInput = CommonStageInput & {
  entity: 'opportunities'
  fields: {
    organizationId?: string | null
    organizationSuiteCrmId?: string | null
    contactIds?: string[]
    ownerContactId?: string | null
    productIds?: string[]
    priority?: string
    name: string
    owner?: string
    organization?: string
    status?: string
    stage?: string
    lossReason?: string
    source?: string
    value?: number
    probability?: number
    expectedClose?: string | null
    notes?: string
  }
}

export type StageLeadInput = CommonStageInput & {
  entity: 'leads'
  fields: {
    organizationId?: string | null
    organizationSuiteCrmId?: string | null
    convertedContactId?: string | null
    convertedOpportunityId?: string | null
    firstName?: string
    lastName?: string
    fullName: string
    companyName?: string
    jobTitle?: string
    email?: string
    phoneWork?: string
    phoneMobile?: string
    status?: string
    source?: string
    assignedTo?: string
    description?: string
    emailOptOut?: boolean
  }
}

export type StageMeetingInput = CommonStageInput & {
  entity: 'meetings'
  fields: {
    organizationId?: string | null
    organizationSuiteCrmId?: string | null
    contactId?: string | null
    contactIds?: string[]
    leadId?: string | null
    opportunityId?: string | null
    parentSuiteCrmId?: string | null
    parentSuiteCrmType?: 'Accounts' | 'Contacts' | 'Leads' | 'Opportunities'
    subject: string
    description?: string
    startsAt: string
    endsAt: string
    timezone?: string
    location?: string
    attendeeEmails?: string[]
    status?: CrmMeeting['status']
    provider?: string
    externalEventId?: string | null
    externalEventUrl?: string | null
    joinUrl?: string | null
    /** Authoritative provider snapshot may explicitly remove old conference data. */
    replaceConferenceDetails?: boolean
  }
}

export type StageCampaignInput = CommonStageInput & {
  entity: 'campaigns'
  fields: {
    name: string
    campaignType?: 'email'
    status?: CrmCampaign['status']
    startDate?: string | null
    endDate?: string | null
    subjectTemplate?: string
    bodyTemplate?: string
    senderEmail?: string
    description?: string
  }
}

export type StageInteractionInput = CommonStageInput & {
  entity: 'interactions'
  fields: {
    organizationId?: string | null
    organizationIds?: string[]
    contactId?: string | null
    contactIds?: string[]
    contactSuiteCrmId?: string | null
    opportunityId?: string | null
    leadId?: string | null
    meetingId?: string | null
    campaignId?: string | null
    parentSuiteCrmId?: string | null
    parentSuiteCrmType?: 'Accounts' | 'Contacts' | 'Leads' | 'Opportunities' | 'Meetings' | 'Campaigns'
    interactionType?: string
    suiteCrmModule?: SuiteCrmInteractionModule | null
    activityStatus?: CrmActivityStatus | null
    durationMinutes?: number | null
    subject: string
    agentEmail?: string | null
    agentSuiteCrmUserId?: string | null
    agentName?: string
    occurredAt?: string | null
    description?: string
    direction?: CrmInteraction['direction']
    deliveryStatus?: string
    providerMessageId?: string | null
    providerThreadId?: string | null
    metadata?: Record<string, unknown>
  }
}

export type StageCrmRecordInput =
  | StageOrganizationInput
  | StageContactInput
  | StageProductInput
  | StageLeadInput
  | StageOpportunityInput
  | StageMeetingInput
  | StageInteractionInput
  | StageCampaignInput

/** Native publication evidence is server-owned state, not authored/source
 * content. Retain it on the stored interaction, but never let a new receipt or
 * capture timestamp manufacture another content revision on identical staging.
 * Empty metadata and receipt-only metadata have the same source identity.
 * Existing stored hashes/outbox keys are not rewritten: their next authorized
 * restaging may enqueue one new revision. Completion must still compare the
 * exact persisted source hash, so an older job cannot mark that revision synced.
 */
function stagedCrmSourceHash(input: StageCrmRecordInput): string {
  if (input.entity !== 'interactions') {
    return crmSourceHash({ fields: input.fields, sourcePayload: input.sourcePayload || {} })
  }
  const fields = { ...input.fields }
  if (fields.metadata !== undefined) {
    const metadata = { ...fields.metadata }
    delete metadata.suiteCrmEmailProjection
    if (Object.keys(metadata).length) fields.metadata = metadata
    else delete fields.metadata
  }
  return crmSourceHash({ fields, sourcePayload: input.sourcePayload || {} })
}

type CrmOutboxItemBase = {
  id: string
  aggregateType: string
  aggregateId: string
  idempotencyKey: string | null
  attempts: number
  lockToken: string
}

export type CrmOutboxItem = CrmOutboxItemBase & (
  | {
    operation: 'upsert_record' | 'delete_record' | 'reproject_record' | 'patch_account_description'
    payload: SuiteCrmOutboxRecord
  }
  | {
    operation: 'upsert_user_identity'
    payload: SuiteCrmUserIdentityOutboxRecord
  }
)

function clean(value: unknown) {
  return String(value ?? '').trim()
}

function normalizedInteractionType(value: unknown) {
  const normalized = clean(value).toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ')
  if (normalized === 'call') return 'call'
  if (normalized === 'meeting' || normalized === 'in person') return 'meeting'
  if (normalized === 'email') return 'email'
  if (normalized === 'campaign') return 'campaign'
  if (normalized === 'note') return 'note'
  return normalized
}

function interactionSuiteCrmModule(fields: StageInteractionInput['fields']): SuiteCrmInteractionModule | null {
  if (fields.suiteCrmModule !== undefined) return fields.suiteCrmModule
  const interactionType = normalizedInteractionType(fields.interactionType)
  if (interactionType === 'call') return 'Calls'
  if (interactionType === 'meeting') return fields.meetingId ? null : 'Meetings'
  if (interactionType === 'email') return 'Emails'
  return 'Notes'
}

function interactionActivityStatus(fields: StageInteractionInput['fields']): CrmActivityStatus | null {
  const moduleName = interactionSuiteCrmModule(fields)
  if (moduleName !== 'Calls' && moduleName !== 'Meetings') return null
  if (fields.activityStatus === 'planned' || fields.activityStatus === 'held' || fields.activityStatus === 'not_held') {
    return fields.activityStatus
  }
  const deliveryStatus = clean(fields.deliveryStatus).toLowerCase().replace(/[_-]+/g, ' ')
  if (['planned', 'queued', 'scheduled'].includes(deliveryStatus)) return 'planned'
  if (['cancelled', 'canceled', 'failed', 'not held', 'missed'].includes(deliveryStatus)) return 'not_held'
  const occurredAt = fields.occurredAt ? new Date(fields.occurredAt) : null
  return occurredAt && Number.isFinite(occurredAt.getTime()) && occurredAt.getTime() > Date.now()
    ? 'planned'
    : 'held'
}

function interactionDurationMinutes(fields: StageInteractionInput['fields']) {
  const requested = Number(fields.durationMinutes)
  if (Number.isFinite(requested)) return Math.max(1, Math.min(Math.trunc(requested), 24 * 60))
  return interactionSuiteCrmModule(fields) === 'Calls' ? 15 : 30
}

function uniqueUuidList(value: unknown) {
  if (!Array.isArray(value)) return []
  const ids = value.map(clean).filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
  return [...new Set(ids)]
}

function nullable(value: unknown) {
  const normalized = clean(value)
  return normalized || null
}

function finite(value: unknown, fallback = 0) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function isoDate(value: unknown) {
  const raw = clean(value)
  if (!raw) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw
  const parsed = new Date(raw)
  if (Number.isNaN(parsed.getTime())) return null
  return parsed.toISOString().slice(0, 10)
}

function isoTimestamp(value: unknown) {
  const raw = clean(value)
  if (!raw) return null
  const parsed = new Date(raw)
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

function suiteCrmDateTime(value: unknown) {
  return isoTimestamp(value)?.replace('T', ' ').replace(/\.\d{3}Z$/, '') || null
}

function suiteCrmAttributes(input: StageCrmRecordInput, referenceCode: string) {
  const globalId = { global_id_c: referenceCode }
  if (input.entity === 'organizations') {
    const fields = input.fields
    return {
      ...globalId,
      name: clean(fields.name),
      account_type: clean(fields.accountType),
      website: clean(fields.website),
      email1: clean(fields.email),
      phone_office: clean(fields.phone),
      billing_address_street: clean(fields.address),
      billing_address_city: clean(fields.city),
      billing_address_state: clean(fields.state),
      billing_address_postalcode: clean(fields.postalCode),
      billing_address_country: clean(fields.country),
      parent_id: clean(fields.parentOrganizationSuiteCrmId),
      description: clean(fields.description),
    }
  }
  if (input.entity === 'contacts') {
    const fields = input.fields
    return {
      ...globalId,
      first_name: clean(fields.firstName),
      last_name: clean(fields.lastName) || clean(fields.fullName),
      title: clean(fields.jobTitle),
      email1: clean(fields.email),
      phone_work: clean(fields.phoneWork),
      phone_mobile: clean(fields.phoneMobile),
      primary_address_street: clean(fields.address),
      primary_address_city: clean(fields.city),
      primary_address_state: clean(fields.state),
      primary_address_postalcode: clean(fields.postalCode),
      primary_address_country: clean(fields.country),
      account_id: clean(fields.organizationSuiteCrmId),
      ...(fields.ownerSuiteCrmUserId === undefined ? {} : {
        assigned_user_id: clean(fields.ownerSuiteCrmUserId),
      }),
      description: clean(fields.description),
    }
  }
  if (input.entity === 'products') {
    const fields = input.fields
    return {
      ...globalId,
      name: clean(fields.name),
      part_number: clean(fields.sku),
      type: clean(fields.productType) || 'Good',
      category: clean(fields.category),
      cost: Math.max(0, finite(fields.cost)),
      price: Math.max(0, finite(fields.price)),
      url: clean(fields.url),
      description: clean(fields.description),
    }
  }
  if (input.entity === 'leads') {
    const fields = input.fields
    return {
      ...globalId,
      first_name: clean(fields.firstName),
      last_name: clean(fields.lastName) || clean(fields.fullName),
      account_name: clean(fields.companyName),
      title: clean(fields.jobTitle),
      email1: clean(fields.email),
      phone_work: clean(fields.phoneWork),
      phone_mobile: clean(fields.phoneMobile),
      status: clean(fields.status),
      lead_source: clean(fields.source),
      description: clean(fields.description),
    }
  }
  if (input.entity === 'opportunities') {
    const fields = input.fields
    return {
      ...globalId,
      name: clean(fields.name),
      account_id: clean(fields.organizationSuiteCrmId),
      sales_stage: suiteCrmOpportunitySalesStage(fields),
      amount: Math.max(0, finite(fields.value)),
      probability: Math.max(0, Math.min(100, finite(fields.probability))),
      date_closed: isoDate(fields.expectedClose),
      lead_source: clean(fields.source),
      description: clean(fields.notes),
    }
  }
  if (input.entity === 'meetings') {
    const fields = input.fields
    const startsAt = new Date(fields.startsAt)
    const endsAt = new Date(fields.endsAt)
    const duration = Number.isFinite(startsAt.getTime()) && Number.isFinite(endsAt.getTime())
      ? Math.max(1, Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000))
      : 30
    return {
      ...globalId,
      name: clean(fields.subject),
      date_start: suiteCrmDateTime(fields.startsAt),
      duration_hours: Math.floor(duration / 60),
      duration_minutes: duration % 60,
      status: clean(fields.status) === 'completed' ? 'Held' : clean(fields.status) === 'cancelled' ? 'Not Held' : 'Planned',
      location: clean(fields.location),
      parent_type: fields.parentSuiteCrmId ? clean(fields.parentSuiteCrmType) : '',
      parent_id: clean(fields.parentSuiteCrmId),
      description: clean(fields.description),
    }
  }
  if (input.entity === 'campaigns') {
    const fields = input.fields
    const status = clean(fields.status)
    return {
      ...globalId,
      name: clean(fields.name),
      campaign_type: 'Email',
      status: status === 'sent' ? 'Complete' : status === 'draft' ? 'Planning' : status === 'paused' ? 'Inactive' : 'Active',
      start_date: isoDate(fields.startDate),
      end_date: isoDate(fields.endDate),
      content: clean(fields.bodyTemplate),
      description: clean(fields.description),
    }
  }
  const fields = input.fields
  const moduleName = interactionSuiteCrmModule(fields)
  if (moduleName === 'Emails') {
    return {
      ...globalId,
      name: clean(fields.subject),
      date_sent_received: suiteCrmDateTime(fields.occurredAt),
      type: 'archived',
      status: clean(fields.deliveryStatus).toLowerCase() === 'received' ? 'read' : 'sent',
      parent_type: fields.parentSuiteCrmId ? clean(fields.parentSuiteCrmType) : '',
      parent_id: clean(fields.parentSuiteCrmId),
      ...(fields.agentSuiteCrmUserId ? { assigned_user_id: clean(fields.agentSuiteCrmUserId) } : {}),
      description: clean(fields.description),
      description_html: '',
    }
  }
  if (moduleName === 'Calls' || moduleName === 'Meetings') {
    const duration = interactionDurationMinutes(fields)
    const activityStatus = interactionActivityStatus(fields)
    return {
      ...globalId,
      name: clean(fields.subject),
      date_start: suiteCrmDateTime(fields.occurredAt),
      duration_hours: Math.floor(duration / 60),
      duration_minutes: duration % 60,
      status: activityStatus === 'planned' ? 'Planned' : activityStatus === 'not_held' ? 'Not Held' : 'Held',
      ...(moduleName === 'Calls' ? {
        direction: clean(fields.direction).toLowerCase() === 'inbound' ? 'Inbound' : 'Outbound',
      } : {}),
      parent_type: fields.parentSuiteCrmId ? clean(fields.parentSuiteCrmType) : '',
      parent_id: clean(fields.parentSuiteCrmId),
      ...(fields.agentSuiteCrmUserId ? { assigned_user_id: clean(fields.agentSuiteCrmUserId) } : {}),
      description: clean(fields.description),
    }
  }
  return {
    ...globalId,
    name: clean(fields.subject),
    occurred_at_c: suiteCrmDateTime(fields.occurredAt),
    parent_type: fields.parentSuiteCrmId ? clean(fields.parentSuiteCrmType) : '',
    parent_id: clean(fields.parentSuiteCrmId),
    contact_id: clean(fields.contactSuiteCrmId),
    ...(fields.agentSuiteCrmUserId ? { assigned_user_id: clean(fields.agentSuiteCrmUserId) } : {}),
    description: clean(fields.description),
  }
}

async function suiteCrmRelationships(
  client: PoolClient,
  input: StageCrmRecordInput,
): Promise<NonNullable<SuiteCrmOutboxRecord['relationships']>> {
  if (input.entity === 'interactions') {
    const moduleName = interactionSuiteCrmModule(input.fields)
    const result = moduleName === 'Notes'
      ? await client.query<{
          link_field_name: 'contact'
          related_module_name: 'Contacts'
          related_bean_id: string
        }>(
          `SELECT 'contact'::text AS link_field_name, 'Contacts'::text AS related_module_name,
             contact.suitecrm_id AS related_bean_id
           FROM crm_interactions interaction
           JOIN crm_contacts contact
             ON contact.pipeline_id = interaction.pipeline_id
            AND contact.id = interaction.contact_id
           WHERE interaction.pipeline_id = $1::uuid
             AND interaction.id = $2::uuid
             AND contact.suitecrm_id IS NOT NULL`,
          [input.pipelineId, input.localId || null],
        )
      : moduleName
        ? await client.query<{
            link_field_name: 'accounts' | 'contacts' | 'leads' | 'opportunity'
            related_module_name: 'Accounts' | 'Contacts' | 'Leads' | 'Opportunities'
            related_bean_id: string
          }>(
            `SELECT 'accounts'::text AS link_field_name, 'Accounts'::text AS related_module_name,
               organization.suitecrm_id AS related_bean_id, 0 AS sort_order
             FROM crm_organizations organization
             WHERE organization.pipeline_id = $1::uuid
               AND (organization.id = $3::uuid OR EXISTS (
                 SELECT 1 FROM crm_interaction_organizations related
                 WHERE related.pipeline_id = organization.pipeline_id
                   AND related.interaction_id = $2::uuid AND related.organization_id = organization.id
               ))
               AND organization.suitecrm_id IS NOT NULL
             UNION ALL
             SELECT 'contacts', 'Contacts', contact.suitecrm_id, 10 + selected.sort_order
             FROM crm_interaction_contacts selected
             JOIN crm_contacts contact
               ON contact.pipeline_id = selected.pipeline_id
              AND contact.id = selected.contact_id
             WHERE selected.pipeline_id = $1::uuid
               AND selected.interaction_id = $2::uuid
               AND contact.suitecrm_id IS NOT NULL
             UNION ALL
             SELECT 'leads', 'Leads', lead.suitecrm_id, 1000
             FROM crm_leads lead
             WHERE lead.pipeline_id = $1::uuid
               AND lead.id = $4::uuid
               AND lead.suitecrm_id IS NOT NULL
             UNION ALL
             SELECT 'opportunity', 'Opportunities', opportunity.suitecrm_id, 1001
             FROM crm_opportunities opportunity
             WHERE $6::boolean
               AND opportunity.pipeline_id = $1::uuid
               AND opportunity.id = $5::uuid
               AND opportunity.suitecrm_id IS NOT NULL
             ORDER BY sort_order, related_bean_id`,
            [
              input.pipelineId,
              input.localId || null,
              input.fields.organizationId || null,
              input.fields.leadId || null,
              input.fields.opportunityId || null,
              moduleName === 'Meetings',
            ],
          )
        : { rows: [] }
    // Notes expose one canonical Contact link. Emails, Calls, and Meetings use
    // their native activity relationships so every selected Contact remains visible.
    return result.rows.map((row) => ({
      linkFieldName: row.link_field_name,
      relatedModuleName: row.related_module_name,
      relatedBeanId: row.related_bean_id,
    }))
  }
  if (input.entity === 'opportunities') {
    const result = await client.query<{
      link_field_name: 'contacts'
      related_module_name: 'Contacts'
      related_bean_id: string
    }>(
      `SELECT 'contacts'::text AS link_field_name, 'Contacts'::text AS related_module_name,
         linked.related_bean_id
       FROM (
         SELECT DISTINCT ON (contact.suitecrm_id)
           contact.suitecrm_id AS related_bean_id, selected.sort_order, contact.id
         FROM (
           SELECT relationship.contact_id, relationship.sort_order
           FROM crm_opportunity_contacts relationship
           WHERE relationship.pipeline_id = $1::uuid
             AND relationship.opportunity_id = $2::uuid
           UNION ALL
           SELECT opportunity.owner_contact_id, -1
           FROM crm_opportunities opportunity
           WHERE opportunity.pipeline_id = $1::uuid
             AND opportunity.id = $2::uuid
             AND opportunity.owner_contact_id IS NOT NULL
         ) selected
         JOIN crm_contacts contact
           ON contact.pipeline_id = $1::uuid
          AND contact.id = selected.contact_id
         WHERE contact.suitecrm_id IS NOT NULL
         ORDER BY contact.suitecrm_id, selected.sort_order, contact.id
       ) linked
       ORDER BY linked.sort_order, linked.id`,
      [input.pipelineId, input.localId || null],
    )
    // Live SuiteCRM metadata has no Opportunities link to AOS_Products. Do not
    // emit a guessed relationship field; the local product join stays durable.
    return result.rows.map((row) => ({
      linkFieldName: row.link_field_name,
      relatedModuleName: row.related_module_name,
      relatedBeanId: row.related_bean_id,
    }))
  }
  if (input.entity !== 'meetings') return []
  const fields = input.fields
  const result = await client.query<{
    link_field_name: 'accounts' | 'contacts' | 'leads' | 'opportunity'
    related_module_name: 'Accounts' | 'Contacts' | 'Leads' | 'Opportunities'
    related_bean_id: string
  }>(
    `SELECT 'accounts'::text AS link_field_name, 'Accounts'::text AS related_module_name, suitecrm_id AS related_bean_id
     FROM crm_organizations
     WHERE pipeline_id = $1::uuid AND id = $2::uuid AND suitecrm_id IS NOT NULL
     UNION ALL
     SELECT 'contacts', 'Contacts', contact.suitecrm_id
     FROM crm_contacts contact
     WHERE contact.pipeline_id = $1::uuid AND contact.suitecrm_id IS NOT NULL
       AND (contact.id = $3::uuid OR EXISTS (
         SELECT 1 FROM crm_meeting_contacts selected
         WHERE selected.pipeline_id = contact.pipeline_id
           AND selected.meeting_id = $6::uuid
           AND selected.contact_id = contact.id
       ))
     UNION ALL
     SELECT 'leads', 'Leads', suitecrm_id
     FROM crm_leads
     WHERE pipeline_id = $1::uuid AND id = $4::uuid AND suitecrm_id IS NOT NULL
     UNION ALL
     SELECT 'opportunity', 'Opportunities', suitecrm_id
     FROM crm_opportunities
     WHERE pipeline_id = $1::uuid AND id = $5::uuid AND suitecrm_id IS NOT NULL`,
    [
      input.pipelineId,
      fields.organizationId || null,
      fields.contactId || null,
      fields.leadId || null,
      fields.opportunityId || null,
      input.localId || null,
    ],
  )
  return result.rows.map((row) => ({
    linkFieldName: row.link_field_name,
    relatedModuleName: row.related_module_name,
    relatedBeanId: row.related_bean_id,
  }))
}

/** Enqueue already holds the interaction row; claim/failure take control first.
 * Publication admission locks control -> interaction -> outbox/context, so
 * those callers cannot race a newly admitted operation. Do not acquire control
 * inside enqueue: interaction -> control would invert admission's lock order. */
function nativeEmailOutboxUnresolvedGuardSql(): string {
  return `NOT (sync_outbox.aggregate_type='crm_interactions'
    AND COALESCE(sync_outbox.payload->>'suiteCrmModule','')='Emails'
    AND sync_outbox.available_at='infinity'::timestamptz) AND NOT EXISTS (
    SELECT 1 FROM crm_native_email_publication_work native_work
    JOIN crm_native_email_publication_admissions native_admission
      ON native_admission.operation_id = native_work.operation_id
    WHERE native_work.work_kind = 'outbox'
      AND native_work.context->>'outboxId' = sync_outbox.id::text
      AND native_admission.state IN ('admitted', 'dispatched', 'unknown')
  )`
}

async function enqueueSuiteCrmRecord(
  client: PoolClient,
  input: StageCrmRecordInput,
  localId: string,
  suiteCrmId: string,
  referenceCode: string,
  sourceHash: string,
  previousSuiteCrmModule?: SuiteCrmInteractionModule | null,
  emailAudienceMode?: ReviewedEmailAudienceMode,
): Promise<string | null> {
  const suiteCrmModule = input.entity === 'interactions'
    ? interactionSuiteCrmModule(input.fields)
    : undefined
  const moduleTransition = input.entity === 'interactions'
    && previousSuiteCrmModule !== undefined
    && previousSuiteCrmModule !== suiteCrmModule
  if (moduleTransition && previousSuiteCrmModule && emailAudienceMode === 'shared' && suiteCrmModule === 'Emails') {
    throw new Error('Shared Email cannot replace another native record type without exact review')
  }
  if (moduleTransition) {
    await client.query(
      `DELETE FROM sync_outbox
       WHERE target_system = 'suitecrm'
         AND aggregate_type = $1
         AND aggregate_id = $2
         AND operation IN ('upsert_record', 'reproject_record')
         AND status IN ('queued', 'failed', 'dead')
         AND ${nativeEmailOutboxUnresolvedGuardSql()}`,
      [`crm_${input.entity}`, localId],
    )
  }
  if (input.entity === 'interactions' && !suiteCrmModule) {
    if (!previousSuiteCrmModule) return null
    const deletePayload: SuiteCrmOutboxRecord = {
      entity: input.entity,
      pipelineId: input.pipelineId,
      localId,
      suiteCrmId,
      suiteCrmModule: previousSuiteCrmModule,
      attributes: {},
    }
    const deleteKey = `crm:${input.entity}:module-delete:v1:${localId}:${previousSuiteCrmModule}`
    const deleted = await client.query<{ idempotency_key: string }>(
      `INSERT INTO sync_outbox (
         aggregate_type, aggregate_id, operation, target_system, payload,
         status, idempotency_key, created_at, available_at, updated_at
       )
       VALUES ($1, $2, 'delete_record', 'suitecrm', $3::jsonb, 'queued', $4, now(), now(), now())
       ON CONFLICT (target_system, idempotency_key)
       WHERE idempotency_key IS NOT NULL
       DO UPDATE SET
         payload = EXCLUDED.payload,
         status = 'queued',
         attempts = 0,
         last_error = NULL,
         available_at = now(),
         processed_at = NULL,
         locked_at = NULL,
         lock_token = NULL,
         updated_at = now()
       WHERE sync_outbox.status IN ('succeeded', 'dead')
         AND ${nativeEmailOutboxUnresolvedGuardSql()}
       RETURNING idempotency_key`,
      [`crm_${input.entity}`, localId, JSON.stringify(deletePayload), deleteKey],
    )
    return deleted.rows[0]?.idempotency_key || null
  }
  const relationships = await suiteCrmRelationships(client, { ...input, localId })
  let emailAddressAttributes: Record<string, string> = {}
  if (input.entity === 'interactions' && suiteCrmModule === 'Emails'
    && (input.fields.metadata?.source === 'gmail-inbound' || input.fields.metadata?.canonicalSourceId)
    && uniqueUuidList([input.fields.metadata.inboundMessageId]).length === 1 && input.fields.providerMessageId) {
    // Recipient categories are not recoverable from legacy recipient_emails,
    // which also contains delivery/forwarding aliases. Only use retained typed
    // top-level evidence belonging to this exact owned message. Ingestion stores
    // receipts in the owner's default pipeline, then can match another pipeline
    // owned by that same actor; shared-pipeline editors cannot borrow the receipt.
    const retained = input.fields.metadata?.canonicalSourceId
      ? await client.query<{ email_address_headers: unknown }>(`SELECT message.raw_metadata->'emailAddressHeaders' AS email_address_headers
        FROM crm_inbound_messages message JOIN crm_email_sources source ON source.id=message.canonical_source_id
          AND source.mailbox_id=message.mailbox_id AND source.owner_email=message.owner_email
        JOIN crm_interactions interaction ON interaction.canonical_source_id=source.id
          AND interaction.id=$1::uuid AND interaction.pipeline_id=$2::uuid
        WHERE message.id=$3::uuid AND source.id=$4::uuid AND source.provider_message_id=$5
          AND source.provider_thread_id IS NOT DISTINCT FROM $6::text LIMIT 2`,
      [localId, input.pipelineId, input.fields.metadata.inboundMessageId, input.fields.metadata.canonicalSourceId,
        input.fields.providerMessageId, input.fields.providerThreadId || null])
      : await client.query<{ email_address_headers: unknown }>(
      `SELECT message.raw_metadata->'emailAddressHeaders' AS email_address_headers
       FROM crm_inbound_messages message
       JOIN pipeline_spaces source_pipeline ON source_pipeline.id = message.pipeline_id
         AND source_pipeline.owner_email = message.owner_email
       JOIN pipeline_spaces target_pipeline ON target_pipeline.id = $2::uuid
         AND target_pipeline.owner_email = message.owner_email
       WHERE message.id = $1::uuid AND message.owner_email = $5
         AND message.external_message_id = $3
         AND message.external_thread_id IS NOT DISTINCT FROM $4::text
         AND message.raw_metadata->>'provider' = 'gmail'
       LIMIT 2`,
      [input.fields.metadata.inboundMessageId, input.pipelineId,
        input.fields.providerMessageId, input.fields.providerThreadId || null, clean(input.actorEmail).toLowerCase()],
    )
    if (retained.rows.length === 1) {
      emailAddressAttributes = suiteCrmEmailAddressAttributes(retained.rows[0].email_address_headers, { stockNative: emailAudienceMode === 'shared' })
    }
  }
  const payload: SuiteCrmOutboxRecord = {
    entity: input.entity,
    pipelineId: input.pipelineId,
    localId,
    suiteCrmId,
    ...(suiteCrmModule ? { suiteCrmModule } : {}),
    ...(moduleTransition && previousSuiteCrmModule
      ? { previousSuiteCrmModule }
      : {}),
    attributes: { ...suiteCrmAttributes(input, referenceCode), ...emailAddressAttributes },
    ...(input.entity === 'products'
      ? {
        currencyCode: normalizeCurrencyCode(
          input.fields.currency,
          DEFAULT_WORKSPACE_CURRENCY_CODE,
        ),
      }
      : {}),
    ...(relationships.length > 0 ? { relationships } : {}),
  }
  if (input.entity === 'interactions' && suiteCrmModule === 'Emails') {
    const audience = await reviewedEmailAudienceWithClient(client, input.pipelineId, emailAudienceMode)
    const accounts = relationships.filter(link => link.relatedModuleName === 'Accounts').map(link => link.relatedBeanId).sort()
    const contacts = relationships.filter(link => link.relatedModuleName === 'Contacts').map(link => link.relatedBeanId).sort()
    const bindings = await client.query<{ contact_id: string; account_id: string }>(`SELECT contact.suitecrm_id AS contact_id,
      company.suitecrm_id AS account_id FROM crm_interaction_contacts related
      JOIN crm_contacts contact ON contact.id=related.contact_id AND contact.pipeline_id=related.pipeline_id
      JOIN crm_organizations company ON company.id=contact.organization_id AND company.pipeline_id=contact.pipeline_id
      WHERE related.interaction_id=$1::uuid AND related.pipeline_id=$2::uuid ORDER BY contact.suitecrm_id`, [localId, input.pipelineId])
    const previous = await client.query<{ receipt: (Pick<SuiteCrmEmailProjectionReadback, 'accounts' | 'contacts' | 'suiteCrmId'>
      & { version?: number; globalId?: string; snapshotFingerprint?: string; sharedPublication?: unknown; sharedRepair?: unknown }) | null }>(`SELECT metadata->'suiteCrmEmailProjection' AS receipt
      FROM crm_interactions WHERE id=$1::uuid AND pipeline_id=$2::uuid`, [localId, input.pipelineId])
    const receipt = previous.rows[0]?.receipt
    const contactAccounts = bindings.rows.map(row => ({ contactId: row.contact_id, accountId: row.account_id }))
    if (audience.policy === 'suitecrm-shared-login') {
      if (!payload.attributes.assigned_user_id && input.fields.agentEmail) {
        // Canonical interaction edits keep the historic App author. Resolve
        // only that exact email's existing native identity, never a name or
        // the current editor. The native CAS still disallows reassignment.
        const mapped = await client.query<{ suitecrm_user_id: string | null }>(`SELECT app_user.suitecrm_user_id
          FROM app_users app_user JOIN pipeline_spaces pipeline ON pipeline.id=$1::uuid
          WHERE app_user.email=$2 AND app_user.status='active' AND app_user.crm_user_enabled
            AND app_user.reference_code IS NOT NULL AND app_user.suitecrm_user_id IS NOT NULL
            AND (pipeline.owner_email=app_user.email OR EXISTS (SELECT 1 FROM pipeline_space_members member
              WHERE member.pipeline_id=pipeline.id AND member.user_email=app_user.email))
          FOR SHARE OF app_user`, [input.pipelineId, clean(input.fields.agentEmail).toLowerCase()])
        if (mapped.rows.length === 1) payload.attributes.assigned_user_id = mapped.rows[0].suitecrm_user_id
      }
      const priorShared = Boolean(receipt?.sharedPublication || receipt?.sharedRepair)
      if (priorShared && (!receipt || receipt.version !== 2 || receipt.suiteCrmId !== suiteCrmId || receipt.globalId !== referenceCode
        || typeof receipt.snapshotFingerprint !== 'string' || !/^[a-f0-9]{64}(?![\s\S])/u.test(receipt.snapshotFingerprint)
        || !Array.isArray(receipt.accounts) || !Array.isArray(receipt.contacts))) throw new Error('Shared SuiteCRM Email prior receipt changed')
      payload.sharedEmailProjection = { version: 1, workspaceId: audience.workspaceId, sourceRevision: sourceHash,
        accounts, contacts, contactAccounts, expectedBeforeFingerprint: priorShared ? receipt!.snapshotFingerprint! : null,
        previousManaged: priorShared ? { accounts: receipt!.accounts, contacts: receipt!.contacts } : { accounts: [], contacts: [] } }
    } else {
      payload.emailProjection = { version: 1, accounts, contacts, contactAccounts,
        previousManaged: { accounts: receipt?.accounts || [], contacts: receipt?.contacts || [] }, audience }
    }
  }
  const operation = moduleTransition && previousSuiteCrmModule
    ? 'reproject_record'
    : 'upsert_record'
  const idempotencyKey = `crm:${input.entity}:v4:${localId}:${suiteCrmModule || 'default'}:${sourceHash}`
  const inserted = await client.query<{ idempotency_key: string }>(
    `
      INSERT INTO sync_outbox (
        aggregate_type, aggregate_id, operation, target_system, payload,
        status, idempotency_key, created_at, available_at, updated_at
      )
      VALUES ($1, $2, $5, 'suitecrm', $3::jsonb, 'queued', $4, now(), now(), now())
      ON CONFLICT (target_system, idempotency_key)
      WHERE idempotency_key IS NOT NULL
      DO UPDATE SET
        payload = EXCLUDED.payload,
        status = 'queued',
        attempts = 0,
        last_error = NULL,
        available_at = now(),
        processed_at = NULL,
        locked_at = NULL,
        lock_token = NULL,
        updated_at = now()
      WHERE sync_outbox.status IN ('succeeded', 'dead')
        AND (NOT (EXCLUDED.payload ? 'sharedEmailProjection') OR sync_outbox.status <> 'dead')
        AND ${nativeEmailOutboxUnresolvedGuardSql()}
      RETURNING idempotency_key
    `,
    [
      `crm_${input.entity}`,
      localId,
      JSON.stringify(payload),
      idempotencyKey,
      operation,
    ],
  )
  return inserted.rows[0]?.idempotency_key || null
}

async function applyWorkspaceOrganizationIdentity(
  client: PoolClient,
  row: { id: string; suitecrm_id: string; reference_code: string },
  referenceCode: string | null | undefined,
) {
  if (!referenceCode) return row
  if (!/^ga(?:[0-9]{7}|[0-9a-v]{12})$/.test(referenceCode)) throw new Error('Workspace organization reference is invalid')
  const result = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
    `UPDATE crm_organizations
     SET reference_code = $2, updated_at = now()
     WHERE id = $1::uuid
     RETURNING id::text, suitecrm_id, reference_code`,
    [row.id, referenceCode],
  )
  return result.rows[0]
}

async function applyAppUserContactIdentity(
  client: PoolClient,
  row: { id: string; suitecrm_id: string; reference_code: string },
  email: string | null | undefined,
  referenceCode: string | null | undefined,
) {
  if (!email && !referenceCode) return row
  if (!email || !referenceCode || !/^gc(?:[0-9]{7}|[0-9a-v]{12})$/.test(referenceCode)) {
    throw new Error('App user contact identity is invalid')
  }
  const result = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
    `UPDATE crm_contacts
     SET app_user_email = $2, reference_code = $3, updated_at = now()
     WHERE id = $1::uuid
     RETURNING id::text, suitecrm_id, reference_code`,
    [row.id, email, referenceCode],
  )
  return result.rows[0]
}

async function stageOrganization(
  client: PoolClient,
  input: StageOrganizationInput,
  suiteCrmId: string,
  sourceHash: string,
  identityKey: string,
) {
  const fields = input.fields
  const relationshipType = fields.relationshipType || 'customer'
  if (input.localId) {
    const updated = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
      `UPDATE crm_organizations SET
         suitecrm_id = COALESCE(suitecrm_id, $3), source_key = $4, identity_key = $4,
         parent_organization_id = $5::uuid, workspace_organization_id = $6::uuid,
         relationship_type = $7, source_sheet_id = COALESCE($8, source_sheet_id),
         source_row_number = COALESCE($9, source_row_number), priority = $10, name = $11,
         account_type = $12, account_manager = $13, website = $14, linkedin_url = $15,
         phone = $16, email = $17, email_opt_out = $18,
         billing_address_street = $19, billing_address_city = $20,
         billing_address_state = $21, billing_address_postal_code = $22,
         billing_address_country = $23, description = $24, source_payload = $25::jsonb,
         sync_status = CASE WHEN source_hash IS DISTINCT FROM $26 THEN 'pending' ELSE sync_status END,
         sync_error = CASE WHEN source_hash IS DISTINCT FROM $26 THEN NULL ELSE sync_error END,
         source_hash = $26, updated_by = $27, updated_at = now()
       WHERE pipeline_id = $1::uuid AND id = $2::uuid
       RETURNING id::text, suitecrm_id, reference_code`,
      [
        input.pipelineId, input.localId, suiteCrmId, identityKey,
        fields.parentOrganizationId || null, fields.workspaceOrganizationId || null, relationshipType,
        input.sourceSheetId || null, input.sourceRowNumber || null, nullable(fields.priority), clean(fields.name),
        nullable(fields.accountType), nullable(fields.accountManager), nullable(fields.website), nullable(fields.linkedinUrl),
        nullable(fields.phone), nullable(fields.email), fields.emailOptOut === true,
        nullable(fields.address), nullable(fields.city), nullable(fields.state), nullable(fields.postalCode),
        nullable(fields.country), nullable(fields.description), JSON.stringify(input.sourcePayload || {}),
        sourceHash, input.actorEmail,
      ],
    )
    if (!updated.rows[0]) throw new Error('CRM organization was not found')
    return applyWorkspaceOrganizationIdentity(
      client,
      updated.rows[0],
      fields.workspaceOrganizationReferenceCode,
    )
  }
  const conflictAction = input.createOnly
    ? 'DO NOTHING'
    : `DO UPDATE SET
        suitecrm_id = COALESCE(crm_organizations.suitecrm_id, EXCLUDED.suitecrm_id),
        source_key = EXCLUDED.source_key,
        parent_organization_id = EXCLUDED.parent_organization_id,
        workspace_organization_id = EXCLUDED.workspace_organization_id,
        relationship_type = EXCLUDED.relationship_type,
        source_sheet_id = COALESCE(EXCLUDED.source_sheet_id, crm_organizations.source_sheet_id),
        source_row_number = COALESCE(EXCLUDED.source_row_number, crm_organizations.source_row_number),
        priority = EXCLUDED.priority,
        name = EXCLUDED.name,
        account_type = EXCLUDED.account_type,
        account_manager = EXCLUDED.account_manager,
        website = EXCLUDED.website,
        linkedin_url = EXCLUDED.linkedin_url,
        phone = EXCLUDED.phone,
        email = EXCLUDED.email,
        email_opt_out = EXCLUDED.email_opt_out,
        billing_address_street = EXCLUDED.billing_address_street,
        billing_address_city = EXCLUDED.billing_address_city,
        billing_address_state = EXCLUDED.billing_address_state,
        billing_address_postal_code = EXCLUDED.billing_address_postal_code,
        billing_address_country = EXCLUDED.billing_address_country,
        description = EXCLUDED.description,
        source_payload = EXCLUDED.source_payload,
        source_hash = EXCLUDED.source_hash,
        sync_status = CASE WHEN crm_organizations.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN 'pending' ELSE crm_organizations.sync_status END,
        sync_error = CASE WHEN crm_organizations.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN NULL ELSE crm_organizations.sync_error END,
        updated_by = EXCLUDED.updated_by,
        updated_at = now()`
  const result = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
    `
      INSERT INTO crm_organizations (
        pipeline_id, suitecrm_id, source_key, identity_key, reference_code, parent_organization_id,
        workspace_organization_id, relationship_type, source_sheet_id, source_row_number,
        priority, name, account_type, account_manager, website, linkedin_url, phone, email, email_opt_out,
        billing_address_street, billing_address_city, billing_address_state,
        billing_address_postal_code, billing_address_country, description,
        source_payload, source_hash, sync_status, sync_error, created_by, updated_by
      )
      VALUES (
        $1::uuid, $2, $3, $3,
        COALESCE((SELECT reference_code FROM crm_organizations WHERE pipeline_id = $1::uuid AND identity_key = $3), allocate_crm_reference('ga')),
        $4::uuid, $5::uuid, $6, $7, $8, $9, $10, $11,
        $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24::jsonb, $25,
        'pending', NULL, $26, $26
      )
      ON CONFLICT (pipeline_id, identity_key) ${conflictAction}
      RETURNING id::text, suitecrm_id, reference_code
    `,
    [
      input.pipelineId, suiteCrmId, identityKey, fields.parentOrganizationId || null,
      fields.workspaceOrganizationId || null, relationshipType, input.sourceSheetId || null,
      input.sourceRowNumber || null, nullable(fields.priority), clean(fields.name), nullable(fields.accountType),
      nullable(fields.accountManager), nullable(fields.website), nullable(fields.linkedinUrl), nullable(fields.phone),
      nullable(fields.email), fields.emailOptOut === true, nullable(fields.address), nullable(fields.city),
      nullable(fields.state), nullable(fields.postalCode), nullable(fields.country), nullable(fields.description),
      JSON.stringify(input.sourcePayload || {}), sourceHash, input.actorEmail,
    ],
  )
  if (!result.rows[0]) {
    throw new Error(
      'CRM organization identity already exists; select the existing organization',
    )
  }
  return applyWorkspaceOrganizationIdentity(
    client,
    result.rows[0],
    fields.workspaceOrganizationReferenceCode,
  )
}

async function stageContact(
  client: PoolClient,
  input: StageContactInput,
  suiteCrmId: string,
  sourceHash: string,
  identityKey: string,
) {
  const fields = input.fields
  if (!fields.organizationId || !fields.organizationSuiteCrmId) {
    throw new Error('CRM contacts require an organization')
  }
  if (input.localId) {
    const updated = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
      `UPDATE crm_contacts SET
         organization_id = $3::uuid, suitecrm_id = COALESCE(suitecrm_id, $4),
         source_key = $5, identity_key = $5, source_sheet_id = COALESCE($6, source_sheet_id),
         source_row_number = COALESCE($7, source_row_number), priority = $8,
         first_name = $9, last_name = $10, full_name = $11, contact_type = $12,
         account_manager = $13, job_title = $14, email = $15, linkedin_url = $16,
         phone_work = $17, phone_mobile = $18, primary_address_street = $19,
         primary_address_city = $20, primary_address_state = $21,
         primary_address_postal_code = $22, primary_address_country = $23,
         description = $24, email_opt_out = $25, source_payload = $26::jsonb,
         pipeline_user = COALESCE($29::boolean, pipeline_user),
         owner_user_reference_code = $30, owner_email = $31, owner_display_name = $32,
         sync_status = CASE WHEN source_hash IS DISTINCT FROM $27 THEN 'pending' ELSE sync_status END,
         sync_error = CASE WHEN source_hash IS DISTINCT FROM $27 THEN NULL ELSE sync_error END,
         source_hash = $27, updated_by = $28, updated_at = now()
       WHERE pipeline_id = $1::uuid AND id = $2::uuid
       RETURNING id::text, suitecrm_id, reference_code`,
      [
        input.pipelineId, input.localId, fields.organizationId || null, suiteCrmId, identityKey,
        input.sourceSheetId || null, input.sourceRowNumber || null, nullable(fields.priority),
        nullable(fields.firstName), nullable(fields.lastName), clean(fields.fullName), nullable(fields.contactType),
        nullable(fields.accountManager), nullable(fields.jobTitle), nullable(fields.email), nullable(fields.linkedinUrl),
        nullable(fields.phoneWork), nullable(fields.phoneMobile), nullable(fields.address), nullable(fields.city),
        nullable(fields.state), nullable(fields.postalCode), nullable(fields.country), nullable(fields.description),
        fields.emailOptOut === true, JSON.stringify(input.sourcePayload || {}), sourceHash, input.actorEmail,
        fields.pipelineUser === undefined ? null : fields.pipelineUser,
        nullable(fields.ownerUserReferenceCode), nullable(fields.ownerEmail), nullable(fields.ownerDisplayName),
      ],
    )
    if (!updated.rows[0]) throw new Error('CRM contact was not found')
    return applyAppUserContactIdentity(
      client,
      updated.rows[0],
      fields.appUserEmail,
      fields.appUserContactReferenceCode,
    )
  }
  const result = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
    `
      INSERT INTO crm_contacts (
        pipeline_id, organization_id, suitecrm_id, source_key, identity_key, reference_code, source_sheet_id, source_row_number,
        priority, first_name, last_name, full_name, contact_type, account_manager, job_title,
        email, linkedin_url, phone_work, phone_mobile, primary_address_street,
        primary_address_city, primary_address_state, primary_address_postal_code,
        primary_address_country, description, email_opt_out, source_payload, source_hash,
        sync_status, sync_error, created_by, updated_by, pipeline_user,
        owner_user_reference_code, owner_email, owner_display_name
      )
      VALUES (
        $1::uuid, $2::uuid, $3, $4, $4,
        COALESCE((SELECT reference_code FROM crm_contacts WHERE pipeline_id = $1::uuid AND identity_key = $4), allocate_crm_reference('gc')),
        $5, $6, $7, $8, $9, $10, $11, $12, $13,
        $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25::jsonb, $26,
        'pending', NULL, $27, $27, COALESCE($28::boolean, false), $29, $30, $31
      )
      ON CONFLICT (pipeline_id, identity_key) ${input.createOnly ? 'DO NOTHING' : `DO UPDATE SET
        organization_id = EXCLUDED.organization_id,
        suitecrm_id = COALESCE(crm_contacts.suitecrm_id, EXCLUDED.suitecrm_id),
        source_key = EXCLUDED.source_key,
        source_sheet_id = COALESCE(EXCLUDED.source_sheet_id, crm_contacts.source_sheet_id),
        source_row_number = COALESCE(EXCLUDED.source_row_number, crm_contacts.source_row_number),
        priority = EXCLUDED.priority,
        first_name = EXCLUDED.first_name,
        last_name = EXCLUDED.last_name,
        full_name = EXCLUDED.full_name,
        contact_type = EXCLUDED.contact_type,
        account_manager = EXCLUDED.account_manager,
        job_title = EXCLUDED.job_title,
        email = EXCLUDED.email,
        linkedin_url = EXCLUDED.linkedin_url,
        phone_work = EXCLUDED.phone_work,
        phone_mobile = EXCLUDED.phone_mobile,
        primary_address_street = EXCLUDED.primary_address_street,
        primary_address_city = EXCLUDED.primary_address_city,
        primary_address_state = EXCLUDED.primary_address_state,
        primary_address_postal_code = EXCLUDED.primary_address_postal_code,
        primary_address_country = EXCLUDED.primary_address_country,
        description = EXCLUDED.description,
        email_opt_out = EXCLUDED.email_opt_out,
        pipeline_user = COALESCE($28::boolean, crm_contacts.pipeline_user),
        owner_user_reference_code = EXCLUDED.owner_user_reference_code,
        owner_email = EXCLUDED.owner_email,
        owner_display_name = EXCLUDED.owner_display_name,
        source_payload = EXCLUDED.source_payload,
        source_hash = EXCLUDED.source_hash,
        sync_status = CASE WHEN crm_contacts.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN 'pending' ELSE crm_contacts.sync_status END,
        sync_error = CASE WHEN crm_contacts.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN NULL ELSE crm_contacts.sync_error END,
        updated_by = EXCLUDED.updated_by,
        updated_at = now()`}
      RETURNING id::text, suitecrm_id, reference_code
    `,
    [
      input.pipelineId, fields.organizationId || null, suiteCrmId, identityKey, input.sourceSheetId || null,
      input.sourceRowNumber || null, nullable(fields.priority), nullable(fields.firstName), nullable(fields.lastName),
      clean(fields.fullName), nullable(fields.contactType), nullable(fields.accountManager), nullable(fields.jobTitle),
      nullable(fields.email), nullable(fields.linkedinUrl), nullable(fields.phoneWork), nullable(fields.phoneMobile),
      nullable(fields.address), nullable(fields.city), nullable(fields.state), nullable(fields.postalCode), nullable(fields.country),
      nullable(fields.description), fields.emailOptOut === true, JSON.stringify(input.sourcePayload || {}), sourceHash, input.actorEmail,
      fields.pipelineUser === undefined ? null : fields.pipelineUser,
      nullable(fields.ownerUserReferenceCode), nullable(fields.ownerEmail), nullable(fields.ownerDisplayName),
    ],
  )
  if (!result.rows[0]) throw new Error('CRM contact identity already exists; select the existing contact')
  return applyAppUserContactIdentity(
    client,
    result.rows[0],
    fields.appUserEmail,
    fields.appUserContactReferenceCode,
  )
}

async function resolveProductCategory(
  client: PoolClient,
  input: StageProductInput,
): Promise<{ id: string | null; name: string }> {
  const requestedId = input.fields.categoryId
  const requestedName = clean(input.fields.category)
  if (requestedId !== undefined) {
    if (!requestedId) return { id: null, name: '' }
    const category = await client.query<{ id: string; name: string }>(
      `SELECT id::text, name
       FROM crm_product_categories
       WHERE pipeline_id = $1::uuid AND id = $2::uuid AND active = true
       LIMIT 1`,
      [input.pipelineId, requestedId],
    )
    if (!category.rows[0]) throw new Error('CRM product category was not found in this pipeline')
    return category.rows[0]
  }

  const current = await client.query<{ category_id: string | null; category: string | null }>(
    `SELECT category_id::text, category
     FROM crm_products
     WHERE pipeline_id = $1::uuid AND source_key = $2
     LIMIT 1`,
    [input.pipelineId, input.sourceKey],
  )
  if (input.fields.category === undefined) {
    return {
      id: current.rows[0]?.category_id || null,
      name: clean(current.rows[0]?.category),
    }
  }
  if (!requestedName) return { id: null, name: '' }
  if (
    current.rows[0]?.category_id
    && clean(current.rows[0].category).toLowerCase() === requestedName.toLowerCase()
  ) {
    return { id: current.rows[0].category_id, name: requestedName }
  }

  const category = await client.query<{ id: string; name: string }>(
    `WITH inserted AS (
       INSERT INTO crm_product_categories (pipeline_id, parent_id, name, created_by, updated_by)
       VALUES ($1::uuid, NULL, $2, $3, $3)
       ON CONFLICT DO NOTHING
       RETURNING id::text, name
     )
     SELECT id, name FROM inserted
     UNION ALL
     SELECT id::text, name
     FROM crm_product_categories
     WHERE pipeline_id = $1::uuid
       AND parent_id IS NULL
       AND active = true
       AND lower(btrim(name)) = lower(btrim($2))
     LIMIT 1`,
    [input.pipelineId, requestedName, input.actorEmail],
  )
  if (!category.rows[0]) throw new Error('CRM product category could not be resolved')
  return category.rows[0]
}

async function stageProduct(client: PoolClient, input: StageProductInput, suiteCrmId: string, sourceHash: string) {
  const fields = input.fields
  const currency = clean(fields.currency).toUpperCase()
    || DEFAULT_WORKSPACE_CURRENCY_CODE
  if (!isIso4217CurrencyCode(currency)) {
    throw new Error('CRM product currency must be a supported ISO 4217 code')
  }
  const sku = clean(fields.sku)
  if (sku.length > 25) throw new Error('CRM product SKU must be 25 characters or fewer')
  const category = await resolveProductCategory(client, input)
  const result = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
    `
      INSERT INTO crm_products (
        pipeline_id, suitecrm_id, source_key, source_sheet_id, source_row_number, reference_code,
        name, sku, product_type, category_id, category, status, price, cost, currency, url, description, active,
        source_payload, source_hash, sync_status, sync_error, created_by, updated_by
      )
      VALUES (
        $1::uuid, $2, $3, $4, $5,
        COALESCE((SELECT reference_code FROM crm_products WHERE pipeline_id = $1::uuid AND source_key = $3), allocate_crm_reference('gp')),
        $6, $7, $8, $9::uuid, $10, $11, $12, $13, $14, $15, $16, $17,
        $18::jsonb, $19, 'pending', NULL, $20, $20
      )
      ON CONFLICT (pipeline_id, source_key) DO UPDATE SET
        suitecrm_id = COALESCE(crm_products.suitecrm_id, EXCLUDED.suitecrm_id),
        source_sheet_id = COALESCE(EXCLUDED.source_sheet_id, crm_products.source_sheet_id),
        source_row_number = COALESCE(EXCLUDED.source_row_number, crm_products.source_row_number),
        name = EXCLUDED.name,
        sku = EXCLUDED.sku,
        product_type = EXCLUDED.product_type,
        category_id = EXCLUDED.category_id,
        category = EXCLUDED.category,
        status = EXCLUDED.status,
        price = EXCLUDED.price,
        cost = EXCLUDED.cost,
        currency = EXCLUDED.currency,
        url = EXCLUDED.url,
        description = EXCLUDED.description,
        active = EXCLUDED.active,
        source_payload = EXCLUDED.source_payload,
        source_hash = EXCLUDED.source_hash,
        sync_status = CASE WHEN crm_products.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN 'pending' ELSE crm_products.sync_status END,
        sync_error = CASE WHEN crm_products.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN NULL ELSE crm_products.sync_error END,
        updated_by = EXCLUDED.updated_by,
        updated_at = now()
      RETURNING id::text, suitecrm_id, reference_code
    `,
    [
      input.pipelineId, suiteCrmId, input.sourceKey, input.sourceSheetId || null,
      input.sourceRowNumber || null, clean(fields.name), nullable(sku), clean(fields.productType) || 'Good',
      category.id, nullable(category.name), clean(fields.status) || 'Active', Math.max(0, finite(fields.price)),
      Math.max(0, finite(fields.cost)), currency, nullable(fields.url), nullable(fields.description), fields.active !== false,
      JSON.stringify(input.sourcePayload || {}), sourceHash, input.actorEmail,
    ],
  )
  return result.rows[0]
}

async function stageLead(client: PoolClient, input: StageLeadInput, suiteCrmId: string, sourceHash: string) {
  const fields = input.fields
  const result = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
    `
      INSERT INTO crm_leads (
        pipeline_id, organization_id, converted_contact_id, converted_opportunity_id,
        suitecrm_id, source_key, reference_code, first_name, last_name, full_name, company_name,
        job_title, email, phone_work, phone_mobile, status, lead_source, assigned_to,
        description, email_opt_out, source_payload, source_hash, sync_status,
        sync_error, created_by, updated_by
      )
      VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6,
        COALESCE((SELECT reference_code FROM crm_leads WHERE pipeline_id = $1::uuid AND source_key = $6), allocate_crm_reference('gl')),
        $7, $8, $9, $10,
        $11, $12, $13, $14, $15, $16, $17, $18, $19, $20::jsonb, $21,
        'pending', NULL, $22, $22
      )
      ON CONFLICT (pipeline_id, source_key) DO UPDATE SET
        organization_id = EXCLUDED.organization_id,
        converted_contact_id = EXCLUDED.converted_contact_id,
        converted_opportunity_id = EXCLUDED.converted_opportunity_id,
        suitecrm_id = COALESCE(crm_leads.suitecrm_id, EXCLUDED.suitecrm_id),
        first_name = EXCLUDED.first_name,
        last_name = EXCLUDED.last_name,
        full_name = EXCLUDED.full_name,
        company_name = EXCLUDED.company_name,
        job_title = EXCLUDED.job_title,
        email = EXCLUDED.email,
        phone_work = EXCLUDED.phone_work,
        phone_mobile = EXCLUDED.phone_mobile,
        status = EXCLUDED.status,
        lead_source = EXCLUDED.lead_source,
        assigned_to = EXCLUDED.assigned_to,
        description = EXCLUDED.description,
        email_opt_out = EXCLUDED.email_opt_out,
        source_payload = EXCLUDED.source_payload,
        source_hash = EXCLUDED.source_hash,
        sync_status = CASE WHEN crm_leads.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN 'pending' ELSE crm_leads.sync_status END,
        sync_error = CASE WHEN crm_leads.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN NULL ELSE crm_leads.sync_error END,
        updated_by = EXCLUDED.updated_by,
        updated_at = now()
      RETURNING id::text, suitecrm_id, reference_code
    `,
    [
      input.pipelineId, fields.organizationId || null, fields.convertedContactId || null,
      fields.convertedOpportunityId || null, suiteCrmId, input.sourceKey, nullable(fields.firstName),
      nullable(fields.lastName), clean(fields.fullName), nullable(fields.companyName), nullable(fields.jobTitle),
      nullable(fields.email), nullable(fields.phoneWork), nullable(fields.phoneMobile), nullable(fields.status),
      nullable(fields.source), nullable(fields.assignedTo), nullable(fields.description), fields.emailOptOut === true,
      JSON.stringify(input.sourcePayload || {}), sourceHash, input.actorEmail,
    ],
  )
  return result.rows[0]
}

async function stageOpportunity(client: PoolClient, input: StageOpportunityInput, suiteCrmId: string, sourceHash: string) {
  const fields = input.fields
  if (fields.ownerContactId) {
    const owner = await client.query(
      `SELECT 1 FROM crm_contacts WHERE pipeline_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [input.pipelineId, fields.ownerContactId],
    )
    if (!owner.rowCount) throw new Error('Opportunity owner contact was not found in this pipeline')
  }
  const result = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
    `
      INSERT INTO crm_opportunities (
        pipeline_id, organization_id, suitecrm_id, source_key, reference_code, source_sheet_id, source_row_number,
        priority, name, owner_name, organization_name, status, stage, loss_reason, lead_source,
        amount, probability, expected_close, description, source_payload, source_hash,
        sync_status, sync_error, created_by, updated_by, owner_contact_id
      )
      VALUES (
        $1::uuid, $2::uuid, $3, $4,
        COALESCE((SELECT reference_code FROM crm_opportunities WHERE pipeline_id = $1::uuid AND source_key = $4), allocate_crm_reference('go')),
        $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17::date, $18, $19::jsonb, $20, 'pending', NULL, $21, $21, $22::uuid
      )
      ON CONFLICT (pipeline_id, source_key) DO UPDATE SET
        organization_id = EXCLUDED.organization_id,
        suitecrm_id = COALESCE(crm_opportunities.suitecrm_id, EXCLUDED.suitecrm_id),
        source_sheet_id = EXCLUDED.source_sheet_id,
        source_row_number = EXCLUDED.source_row_number,
        priority = EXCLUDED.priority,
        name = EXCLUDED.name,
        owner_name = EXCLUDED.owner_name,
        organization_name = EXCLUDED.organization_name,
        status = EXCLUDED.status,
        stage = EXCLUDED.stage,
        loss_reason = EXCLUDED.loss_reason,
        lead_source = EXCLUDED.lead_source,
        amount = EXCLUDED.amount,
        probability = EXCLUDED.probability,
        expected_close = EXCLUDED.expected_close,
        description = EXCLUDED.description,
        owner_contact_id = CASE WHEN $23::boolean THEN EXCLUDED.owner_contact_id ELSE crm_opportunities.owner_contact_id END,
        source_payload = EXCLUDED.source_payload,
        source_hash = EXCLUDED.source_hash,
        sync_status = CASE WHEN crm_opportunities.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN 'pending' ELSE crm_opportunities.sync_status END,
        sync_error = CASE WHEN crm_opportunities.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN NULL ELSE crm_opportunities.sync_error END,
        updated_by = EXCLUDED.updated_by,
        updated_at = now()
      RETURNING id::text, suitecrm_id, reference_code
    `,
    [
      input.pipelineId, fields.organizationId || null, suiteCrmId, input.sourceKey, input.sourceSheetId || null,
      input.sourceRowNumber || null, nullable(fields.priority), clean(fields.name), nullable(fields.owner),
      nullable(fields.organization), nullable(fields.status), nullable(fields.stage), nullable(fields.lossReason),
      nullable(fields.source), Math.max(0, finite(fields.value)), Math.max(0, Math.min(100, finite(fields.probability))),
      isoDate(fields.expectedClose), nullable(fields.notes), JSON.stringify(input.sourcePayload || {}), sourceHash, input.actorEmail,
      fields.ownerContactId || null, fields.ownerContactId !== undefined,
    ],
  )
  const row = result.rows[0]
  if (input.fields.contactIds !== undefined) {
    const contactIds = uniqueUuidList(input.fields.contactIds)
    if (contactIds.length !== input.fields.contactIds.length) throw new Error('Opportunity contact selection is invalid')
    if (contactIds.length > 0) {
      const eligible = await client.query<{ id: string }>(
        `SELECT id::text
         FROM crm_contacts
         WHERE pipeline_id = $1::uuid
           AND id = ANY($2::uuid[])
           AND organization_id = $3::uuid`,
        [input.pipelineId, contactIds, input.fields.organizationId || null],
      )
      if (eligible.rowCount !== contactIds.length) {
        throw new Error('Opportunity contacts must belong to the selected organization')
      }
    }
    await client.query(
      `DELETE FROM crm_opportunity_contacts
       WHERE pipeline_id = $1::uuid AND opportunity_id = $2::uuid`,
      [input.pipelineId, row.id],
    )
    for (const [index, contactId] of contactIds.entries()) {
      await client.query(
        `INSERT INTO crm_opportunity_contacts (
           pipeline_id, opportunity_id, contact_id, is_primary, sort_order, created_by, updated_at
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, now())`,
        [input.pipelineId, row.id, contactId, index === 0, index, input.actorEmail],
      )
    }
  }
  if (input.fields.productIds !== undefined) {
    const productIds = uniqueUuidList(input.fields.productIds)
    if (productIds.length !== input.fields.productIds.length) throw new Error('Opportunity product selection is invalid')
    if (productIds.length > 0) {
      const eligible = await client.query<{ id: string }>(
        `SELECT id::text
         FROM crm_products
         WHERE pipeline_id = $1::uuid
           AND id = ANY($2::uuid[])`,
        [input.pipelineId, productIds],
      )
      if (eligible.rowCount !== productIds.length) {
        throw new Error('Opportunity products must belong to the selected pipeline')
      }
    }
    await client.query(
      `DELETE FROM crm_opportunity_products
       WHERE pipeline_id = $1::uuid AND opportunity_id = $2::uuid`,
      [input.pipelineId, row.id],
    )
    for (const [index, productId] of productIds.entries()) {
      await client.query(
        `INSERT INTO crm_opportunity_products (
           pipeline_id, opportunity_id, product_id, sort_order, created_by, updated_at
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, now())`,
        [input.pipelineId, row.id, productId, index, input.actorEmail],
      )
    }
  }
  return row
}

async function stageMeeting(client: PoolClient, input: StageMeetingInput, suiteCrmId: string, sourceHash: string) {
  const fields = input.fields
  const startsAt = isoTimestamp(fields.startsAt)
  const endsAt = isoTimestamp(fields.endsAt)
  if (!startsAt || !endsAt || Date.parse(endsAt) <= Date.parse(startsAt)) throw new Error('CRM meeting time is invalid')
  const result = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
    `
      INSERT INTO crm_meetings (
        pipeline_id, organization_id, contact_id, lead_id, opportunity_id, suitecrm_id,
        source_key, reference_code, subject, description, starts_at, ends_at, timezone, location,
        attendee_emails, status, provider, external_event_id, external_event_url,
        join_url, source_payload, source_hash, sync_status, sync_error, created_by, updated_by
      )
      VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7,
        COALESCE((SELECT reference_code FROM crm_meetings WHERE pipeline_id = $1::uuid AND source_key = $7), allocate_crm_reference('gm')),
        $8, $9,
        $10::timestamptz, $11::timestamptz, $12, $13, $14::text[], $15, $16,
        $17, $18, $19, $20::jsonb, $21, 'pending', NULL, $22, $22
      )
      ON CONFLICT (pipeline_id, source_key) DO UPDATE SET
        organization_id = EXCLUDED.organization_id,
        contact_id = EXCLUDED.contact_id,
        lead_id = EXCLUDED.lead_id,
        opportunity_id = EXCLUDED.opportunity_id,
        suitecrm_id = COALESCE(crm_meetings.suitecrm_id, EXCLUDED.suitecrm_id),
        subject = EXCLUDED.subject,
        description = EXCLUDED.description,
        starts_at = EXCLUDED.starts_at,
        ends_at = EXCLUDED.ends_at,
        timezone = EXCLUDED.timezone,
        location = EXCLUDED.location,
        attendee_emails = EXCLUDED.attendee_emails,
        status = EXCLUDED.status,
        provider = EXCLUDED.provider,
        external_event_id = COALESCE(EXCLUDED.external_event_id, crm_meetings.external_event_id),
        external_event_url = COALESCE(EXCLUDED.external_event_url, crm_meetings.external_event_url),
        join_url = CASE WHEN $23::boolean THEN EXCLUDED.join_url ELSE COALESCE(EXCLUDED.join_url, crm_meetings.join_url) END,
        source_payload = EXCLUDED.source_payload,
        source_hash = EXCLUDED.source_hash,
        sync_status = CASE WHEN crm_meetings.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN 'pending' ELSE crm_meetings.sync_status END,
        sync_error = CASE WHEN crm_meetings.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN NULL ELSE crm_meetings.sync_error END,
        updated_by = EXCLUDED.updated_by,
        updated_at = now()
      RETURNING id::text, suitecrm_id, reference_code
    `,
    [
      input.pipelineId, fields.organizationId || null, fields.contactId || null, fields.leadId || null,
      fields.opportunityId || null, suiteCrmId, input.sourceKey, clean(fields.subject), nullable(fields.description),
      startsAt, endsAt, clean(fields.timezone) || 'America/New_York', nullable(fields.location), fields.attendeeEmails || [],
      fields.status || 'planned', nullable(fields.provider), fields.externalEventId || null,
      fields.externalEventUrl || null, fields.joinUrl || null, JSON.stringify(input.sourcePayload || {}),
      sourceHash, input.actorEmail, fields.replaceConferenceDetails === true,
    ],
  )
  const row = result.rows[0]
  // Calendar snapshots replace the complete attendee set explicitly. Legacy
  // primary-contact edits must not discard other durable attendee links.
  if (fields.contactIds !== undefined) {
    await client.query(
      `DELETE FROM crm_meeting_contacts WHERE pipeline_id = $1::uuid AND meeting_id = $2::uuid`,
      [input.pipelineId, row.id],
    )
    for (const [index, contactId] of fields.contactIds.entries()) {
      await client.query(
        `INSERT INTO crm_meeting_contacts (pipeline_id, meeting_id, contact_id, sort_order, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5)`,
        [input.pipelineId, row.id, contactId, index, input.actorEmail],
      )
    }
  }
  return row
}

async function stageCampaign(client: PoolClient, input: StageCampaignInput, suiteCrmId: string, sourceHash: string) {
  const fields = input.fields
  const result = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
    `
      INSERT INTO crm_campaigns (
        pipeline_id, suitecrm_id, source_key, reference_code, name, campaign_type, status,
        start_date, end_date, subject_template, body_template, sender_email,
        description, source_payload, source_hash, sync_status, sync_error, created_by, updated_by
      )
      VALUES (
        $1::uuid, $2, $3,
        COALESCE((SELECT reference_code FROM crm_campaigns WHERE pipeline_id = $1::uuid AND source_key = $3), allocate_crm_reference('gk')),
        $4, $5, $6, $7::date, $8::date, $9, $10, $11,
        $12, $13::jsonb, $14, 'pending', NULL, $15, $15
      )
      ON CONFLICT (pipeline_id, source_key) DO UPDATE SET
        suitecrm_id = COALESCE(crm_campaigns.suitecrm_id, EXCLUDED.suitecrm_id),
        name = EXCLUDED.name,
        campaign_type = EXCLUDED.campaign_type,
        status = EXCLUDED.status,
        start_date = EXCLUDED.start_date,
        end_date = EXCLUDED.end_date,
        subject_template = EXCLUDED.subject_template,
        body_template = EXCLUDED.body_template,
        sender_email = EXCLUDED.sender_email,
        description = EXCLUDED.description,
        source_payload = EXCLUDED.source_payload,
        source_hash = EXCLUDED.source_hash,
        sync_status = CASE WHEN crm_campaigns.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN 'pending' ELSE crm_campaigns.sync_status END,
        sync_error = CASE WHEN crm_campaigns.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN NULL ELSE crm_campaigns.sync_error END,
        updated_by = EXCLUDED.updated_by,
        updated_at = now()
      RETURNING id::text, suitecrm_id, reference_code
    `,
    [
      input.pipelineId, suiteCrmId, input.sourceKey, clean(fields.name), fields.campaignType || 'email',
      fields.status || 'draft', isoDate(fields.startDate), isoDate(fields.endDate), nullable(fields.subjectTemplate),
      nullable(fields.bodyTemplate), nullable(fields.senderEmail), nullable(fields.description),
      JSON.stringify(input.sourcePayload || {}), sourceHash, input.actorEmail,
    ],
  )
  return result.rows[0]
}

async function stageInteraction(client: PoolClient, input: StageInteractionInput, suiteCrmId: string, sourceHash: string) {
  await client.query("SELECT set_config('clawpilot.crm_shared_write_v1', 'on', true)")
  const fields = input.fields
  const canonicalSourceId = clean(fields.metadata?.canonicalSourceId)
  if (canonicalSourceId) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`crm-canonical-email-placement:${canonicalSourceId}`])
    const placement = await client.query<{ id: string; pipeline_id: string; source_key: string }>(`SELECT id::text,pipeline_id::text,source_key
      FROM crm_interactions WHERE canonical_source_id=$1::uuid FOR UPDATE`, [canonicalSourceId])
    if (placement.rows.length > 1 || placement.rows.some(row => row.pipeline_id !== input.pipelineId
      || (row.id !== input.localId && row.source_key !== input.sourceKey))) {
      throw new Error('Canonical Email already has a different CRM placement; reviewed transfer is required')
    }
  }
  const interactionType = normalizedInteractionType(fields.interactionType) || 'note'
  const suiteCrmModule = interactionSuiteCrmModule(fields)
  const activityStatus = interactionActivityStatus(fields)
  const durationMinutes = suiteCrmModule === 'Calls' || suiteCrmModule === 'Meetings'
    ? interactionDurationMinutes(fields)
    : null
  const result = await client.query<{ id: string; suitecrm_id: string; reference_code: string }>(
    `
      INSERT INTO crm_interactions (
        pipeline_id, organization_id, contact_id, lead_id, opportunity_id, meeting_id,
        campaign_id, suitecrm_id, source_key, reference_code, source_sheet_id, source_row_number,
        interaction_type, suitecrm_module, activity_status, duration_minutes,
        subject, agent_email, agent_name, occurred_at, description, direction,
        delivery_status, provider_message_id, provider_thread_id, metadata,
        source_payload, source_hash, sync_status, sync_error, created_by, updated_by
      )
      VALUES (
        $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7::uuid,
        $8, $9,
        COALESCE((SELECT reference_code FROM crm_interactions WHERE pipeline_id = $1::uuid AND source_key = $9), allocate_crm_reference('gi')),
        $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::timestamptz, $20, $21, $22,
        $23, $24, $25::jsonb, $26::jsonb, $27, 'pending', NULL, $28, $28
      )
      ON CONFLICT (pipeline_id, source_key) DO UPDATE SET
        organization_id = EXCLUDED.organization_id,
        contact_id = EXCLUDED.contact_id,
        lead_id = EXCLUDED.lead_id,
        opportunity_id = EXCLUDED.opportunity_id,
        meeting_id = EXCLUDED.meeting_id,
        campaign_id = EXCLUDED.campaign_id,
        suitecrm_id = COALESCE(crm_interactions.suitecrm_id, EXCLUDED.suitecrm_id),
        source_sheet_id = EXCLUDED.source_sheet_id,
        source_row_number = EXCLUDED.source_row_number,
        interaction_type = EXCLUDED.interaction_type,
        suitecrm_module = EXCLUDED.suitecrm_module,
        activity_status = EXCLUDED.activity_status,
        duration_minutes = EXCLUDED.duration_minutes,
        subject = EXCLUDED.subject,
        agent_email = EXCLUDED.agent_email,
        agent_name = EXCLUDED.agent_name,
        occurred_at = EXCLUDED.occurred_at,
        description = EXCLUDED.description,
        direction = EXCLUDED.direction,
        delivery_status = EXCLUDED.delivery_status,
        provider_message_id = EXCLUDED.provider_message_id,
        provider_thread_id = EXCLUDED.provider_thread_id,
        metadata = EXCLUDED.metadata,
        source_payload = EXCLUDED.source_payload,
        source_hash = EXCLUDED.source_hash,
        sync_status = CASE WHEN crm_interactions.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN 'pending' ELSE crm_interactions.sync_status END,
        sync_error = CASE WHEN crm_interactions.source_hash IS DISTINCT FROM EXCLUDED.source_hash THEN NULL ELSE crm_interactions.sync_error END,
        updated_by = EXCLUDED.updated_by,
        updated_at = now()
      RETURNING id::text, suitecrm_id, reference_code
    `,
    [
      input.pipelineId, fields.organizationId || null, fields.contactId || null, fields.leadId || null,
      fields.opportunityId || null, fields.meetingId || null, fields.campaignId || null,
      suiteCrmId, input.sourceKey, input.sourceSheetId || null, input.sourceRowNumber || null,
      interactionType, suiteCrmModule, activityStatus, durationMinutes, clean(fields.subject),
      fields.agentEmail || null, nullable(fields.agentName), isoTimestamp(fields.occurredAt),
      nullable(fields.description), fields.direction || 'internal', nullable(fields.deliveryStatus),
      fields.providerMessageId || null,
      fields.providerThreadId || null, JSON.stringify(fields.metadata || {}),
      JSON.stringify(input.sourcePayload || {}), sourceHash, input.actorEmail,
    ],
  )
  const row = result.rows[0]
  if (canonicalSourceId) {
    const source = await client.query(`SELECT source.id, pipeline.owner_email AS target_owner FROM crm_email_sources source
      JOIN pipeline_spaces pipeline ON pipeline.id=$2::uuid
      JOIN app_user_organization_memberships membership ON membership.organization_id=pipeline.workspace_organization_id
        AND membership.user_email=$3 AND membership.status='active'
      JOIN app_users actor ON actor.email=membership.user_email AND actor.status='active'
      WHERE source.id=$1::uuid AND (source.owner_email=$3 OR source.owner_email=pipeline.owner_email OR EXISTS(SELECT 1 FROM crm_interactions attached
        WHERE attached.id=$6::uuid AND attached.canonical_source_id=source.id)) AND source.provider_message_id=$4
        AND (pipeline.owner_email=$3 OR EXISTS(SELECT 1 FROM pipeline_space_members editor
          WHERE editor.pipeline_id=pipeline.id AND editor.user_email=$3 AND editor.access_role='editor'))
        AND source.provider_thread_id IS NOT DISTINCT FROM $5::text AND NOT pipeline.reference_access_disabled FOR SHARE OF source,pipeline,membership,actor`,
    [canonicalSourceId, input.pipelineId, input.actorEmail, fields.providerMessageId, fields.providerThreadId || null, row.id])
    if (source.rows.length !== 1) throw new Error('Canonical email source is unavailable in this scope')
    if (source.rows[0].target_owner !== input.actorEmail) {
      const editor = await client.query(`SELECT user_email FROM pipeline_space_members
        WHERE pipeline_id=$1::uuid AND user_email=$2 AND access_role='editor' FOR SHARE`, [input.pipelineId, input.actorEmail])
      if (editor.rows.length !== 1) throw new Error('Canonical Email editing access was revoked')
    }
    const bound = await client.query(`UPDATE crm_interactions SET canonical_source_id=$2::uuid WHERE id=$1::uuid
      AND (canonical_source_id IS NULL OR canonical_source_id=$2::uuid) RETURNING id`, [row.id, canonicalSourceId])
    if (bound.rows.length !== 1) throw new Error('Canonical Email source binding conflicts with the retained record')
  }
  const organizationIds = fields.organizationIds || (fields.organizationId ? [fields.organizationId] : [])
  await client.query(
    `DELETE FROM crm_interaction_organizations WHERE pipeline_id = $1::uuid AND interaction_id = $2::uuid
       AND NOT (organization_id = ANY($3::uuid[]))`,
    [input.pipelineId, row.id, organizationIds],
  )
  for (const [index, organizationId] of organizationIds.entries()) {
    await client.query(
      `INSERT INTO crm_interaction_organizations (
         pipeline_id, interaction_id, organization_id, is_primary, sort_order, created_by
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6)
       ON CONFLICT (interaction_id, organization_id) DO UPDATE SET
         is_primary = EXCLUDED.is_primary, sort_order = EXCLUDED.sort_order, updated_at = now()
       WHERE (crm_interaction_organizations.is_primary, crm_interaction_organizations.sort_order)
         IS DISTINCT FROM (EXCLUDED.is_primary, EXCLUDED.sort_order)`,
      [input.pipelineId, row.id, organizationId, index === 0, index, input.actorEmail],
    )
  }
  const contactSelectionWasProvided = fields.contactIds !== undefined || fields.contactId !== undefined
  if (contactSelectionWasProvided) {
    const selectedContactIds = fields.contactIds !== undefined
      ? uniqueUuidList(fields.contactIds)
      : uniqueUuidList(fields.contactId ? [fields.contactId] : [])
    const expectedSelectionSize = fields.contactIds !== undefined
      ? fields.contactIds.length
      : fields.contactId
        ? 1
        : 0
    if (selectedContactIds.length !== expectedSelectionSize) {
      throw new Error('Interaction contact selection is invalid')
    }
    await client.query(
      `DELETE FROM crm_interaction_contacts
       WHERE pipeline_id = $1::uuid AND interaction_id = $2::uuid`,
      [input.pipelineId, row.id],
    )
    for (const [index, contactId] of selectedContactIds.entries()) {
      await client.query(
        `INSERT INTO crm_interaction_contacts (
           pipeline_id, interaction_id, contact_id, is_primary, sort_order, created_by, updated_at
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, now())`,
        [input.pipelineId, row.id, contactId, index === 0, index, input.actorEmail],
      )
    }
  }
  return row
}

function crmReferenceDestination(referenceCode: string) {
  const origin = appPublicUrl()
  if (!origin.startsWith('https://')) return null
  const destination = new URL(`/crm/${encodeURIComponent(referenceCode)}`, origin)
  return destination.toString()
}

function crmReferenceShortUrl(referenceCode: unknown) {
  const code = clean(referenceCode)
  if (!code) return null
  try {
    const url = new URL(shortLinkUrl(code))
    return url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

async function ensureCrmReferenceShortLink(
  client: PoolClient,
  input: { pipelineId: string; entity: CrmEntity; referenceCode: string; title: string },
) {
  const destinationUrl = crmReferenceDestination(input.referenceCode)
  if (!destinationUrl) return null
  const owner = await client.query<{
    owner_email: string
    organization_id: string
    reference_access_disabled: boolean
  }>(
    `SELECT pipeline.owner_email, pipeline.workspace_organization_id::text AS organization_id,
       pipeline.reference_access_disabled
     FROM pipeline_spaces pipeline
     WHERE pipeline.id = $1::uuid
       AND pipeline.workspace_organization_id IS NOT NULL
     LIMIT 1
     FOR SHARE OF pipeline`,
    [input.pipelineId],
  )
  if (!owner.rows[0]) throw new Error('CRM pipeline owner was not found')
  if (owner.rows[0].reference_access_disabled) return null
  const inserted = await client.query<{ slug: string }>(
    `INSERT INTO short_links (
       owner_email, organization_root_id, source_app, slug, destination_url, title, tags, created_at, updated_at
     )
     VALUES ($1, $2::uuid, 'clawpilot-crm', $3, $4, $5, $6::text[], now(), now())
     ON CONFLICT (slug) DO UPDATE SET
       organization_root_id = EXCLUDED.organization_root_id,
       destination_url = EXCLUDED.destination_url,
       title = EXCLUDED.title,
       tags = EXCLUDED.tags,
       deleted_at = NULL,
       disabled_at = NULL,
       updated_at = now()
     WHERE short_links.source_app = 'clawpilot-crm'
       AND short_links.owner_email = EXCLUDED.owner_email
     RETURNING slug`,
    [
      owner.rows[0].owner_email,
      owner.rows[0].organization_id,
      input.referenceCode,
      destinationUrl,
      input.title.slice(0, 200),
      ['crm', input.entity, input.referenceCode],
    ],
  )
  return inserted.rows[0] ? crmReferenceShortUrl(input.referenceCode) : null
}

type CrmContactOwnerSnapshot = {
  referenceCode: string
  email: string
  displayName: string
  suiteCrmUserId: string | null
  accountManager: string
}

function contactOwnerFields(
  fields: StageContactInput['fields'],
  owner: CrmContactOwnerSnapshot,
): StageContactInput['fields'] {
  return {
    ...fields,
    accountManager: owner.displayName,
    ownerUserReferenceCode: owner.referenceCode,
    ownerEmail: owner.email,
    ownerDisplayName: owner.displayName,
    ownerSuiteCrmUserId: owner.suiteCrmUserId,
  }
}

async function currentCrmContactOwner(
  client: PoolClient,
  input: Pick<StageContactInput, 'pipelineId' | 'localId'>,
): Promise<CrmContactOwnerSnapshot | null> {
  if (!input.localId) return null
  const result = await client.query<{
    owner_user_reference_code: string | null
    owner_email: string | null
    owner_display_name: string | null
    account_manager: string | null
    suitecrm_user_id: string | null
  }>(
    `SELECT contact.owner_user_reference_code, contact.owner_email, contact.owner_display_name,
       contact.account_manager, app_user.suitecrm_user_id
     FROM crm_contacts contact
     LEFT JOIN app_users app_user
       ON app_user.reference_code = contact.owner_user_reference_code
     WHERE contact.pipeline_id = $1::uuid AND contact.id = $2::uuid
     LIMIT 1`,
    [input.pipelineId, input.localId],
  )
  const row = result.rows[0]
  const referenceCode = clean(row?.owner_user_reference_code).toLowerCase()
  const email = clean(row?.owner_email).toLowerCase()
  const displayName = clean(row?.owner_display_name)
  if (!/^gu(?:[0-9]{7}|[0-9a-v]{12})$/.test(referenceCode) || !email || !displayName) return null
  return {
    referenceCode,
    email,
    displayName,
    suiteCrmUserId: nullable(row?.suitecrm_user_id),
    accountManager: clean(row.account_manager) || displayName,
  }
}

async function activeCrmContactOwners(
  client: PoolClient,
  input: { pipelineId: string; referenceCode?: string; legacyOwner?: string },
): Promise<CrmContactOwnerSnapshot[]> {
  const referenceCode = clean(input.referenceCode).toLowerCase()
  const legacyOwner = clean(input.legacyOwner).toLowerCase()
  const result = await client.query<{
    reference_code: string
    email: string
    display_name: string | null
    suitecrm_user_id: string | null
  }>(
    `SELECT app_user.reference_code, app_user.email, app_user.display_name, app_user.suitecrm_user_id
     FROM app_users app_user
     JOIN pipeline_spaces pipeline ON pipeline.id = $1::uuid
     LEFT JOIN pipeline_space_members membership
       ON membership.pipeline_id = pipeline.id
      AND membership.user_email = app_user.email
     WHERE app_user.status = 'active'
       AND app_user.crm_user_enabled = true
       AND app_user.reference_code IS NOT NULL
       AND (pipeline.owner_email = app_user.email OR membership.user_email IS NOT NULL)
       AND (
         ($2 <> '' AND app_user.reference_code = $2)
         OR (
           $2 = ''
           AND $3 <> ''
           AND (
             app_user.email = $3
             OR lower(COALESCE(NULLIF(btrim(app_user.display_name), ''), app_user.email)) = $3
           )
         )
       )
     ORDER BY CASE WHEN app_user.email = $3 THEN 0 ELSE 1 END, app_user.email
     FOR SHARE OF app_user`,
    [input.pipelineId, referenceCode, legacyOwner],
  )
  return result.rows.map((row) => ({
    referenceCode: row.reference_code,
    email: row.email,
    displayName: clean(row.display_name) || row.email,
    suiteCrmUserId: nullable(row.suitecrm_user_id),
    accountManager: clean(row.display_name) || row.email,
  }))
}

async function normalizeStageContactOwner(
  client: PoolClient,
  input: StageContactInput,
): Promise<StageContactInput> {
  const fields = input.fields
  const current = await currentCrmContactOwner(client, input)
  const selectionSpecified = Object.prototype.hasOwnProperty.call(fields, 'ownerUserReferenceCode')

  if (selectionSpecified) {
    const requestedReference = clean(fields.ownerUserReferenceCode).toLowerCase()
    if (!requestedReference) {
      return {
        ...input,
        fields: {
          ...fields,
          accountManager: '',
          ownerUserReferenceCode: null,
          ownerEmail: null,
          ownerDisplayName: null,
          ownerSuiteCrmUserId: null,
        },
      }
    }
    if (!/^gu(?:[0-9]{7}|[0-9a-v]{12})$/.test(requestedReference)) throw new Error('Contact owner identity is invalid')
    const [owner] = await activeCrmContactOwners(client, {
      pipelineId: input.pipelineId,
      referenceCode: requestedReference,
    })
    if (owner) return { ...input, fields: contactOwnerFields(fields, owner) }
    if (current?.referenceCode === requestedReference) {
      return { ...input, fields: contactOwnerFields(fields, current) }
    }
    throw new Error('Contact owner must be an active ClawPilot user with pipeline access')
  }

  const legacyOwner = clean(fields.accountManager)
  if (legacyOwner) {
    const candidates = await activeCrmContactOwners(client, {
      pipelineId: input.pipelineId,
      legacyOwner,
    })
    const exactEmailMatches = candidates.filter((candidate) => candidate.email === legacyOwner.toLowerCase())
    const bestMatches = exactEmailMatches.length > 0 ? exactEmailMatches : candidates
    if (bestMatches.length === 1) {
      return { ...input, fields: contactOwnerFields(fields, bestMatches[0]) }
    }
    const normalizedLegacy = legacyOwner.toLowerCase()
    if (current && [current.accountManager, current.displayName, current.email].some((value) => (
      value.toLowerCase() === normalizedLegacy
    ))) {
      return { ...input, fields: contactOwnerFields(fields, current) }
    }
  } else if (current) {
    return { ...input, fields: contactOwnerFields(fields, current) }
  }

  return {
    ...input,
    fields: {
      ...fields,
      ownerUserReferenceCode: null,
      ownerEmail: null,
      ownerDisplayName: null,
      ownerSuiteCrmUserId: undefined,
    },
  }
}

type ContactAliasKind = 'source' | 'former_identity' | 'merged_contact'

type ContactStageResolution = {
  input: StageContactInput
  aliases: Array<{ key: string; kind: ContactAliasKind }>
}

async function resolveContactStageIdentity(
  client: PoolClient,
  input: StageContactInput,
): Promise<ContactStageResolution> {
  const rawSourceKey = clean(input.sourceKey)
  const emailIdentity = clean(input.fields.email)
    ? contactIdentityKey(input.fields)
    : ''
  const nameIdentity = contactNameIdentityKey(input.fields)
  const lookupKeys = [...new Set([rawSourceKey, emailIdentity, nameIdentity].filter(Boolean))]
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
    [`crm-contact-identity:${input.pipelineId}:${lookupKeys.sort().join('|')}`],
  )

  const aliases = await client.query<{ contact_id: string; source_key: string }>(
    `SELECT contact_id::text, source_key
     FROM crm_contact_source_aliases
     WHERE pipeline_id = $1::uuid
       AND source_key = ANY($2::text[])
     ORDER BY source_key
     FOR UPDATE`,
    [input.pipelineId, lookupKeys],
  )
  const aliasContactIds = [...new Set(aliases.rows.map((row) => row.contact_id))]
  if (aliasContactIds.length > 1) {
    throw new Error('Contact source and identity aliases resolve to different contacts')
  }

  const normalizedName = normalizedCrmIdentityText(input.fields.fullName)
  const matches = await client.query<Record<string, unknown>>(
    `SELECT *
     FROM crm_contacts
     WHERE pipeline_id = $1::uuid
       AND ${activeCrmRecordSql('crm_contacts')}
       AND (
         ($3::uuid IS NOT NULL AND id = $3::uuid)
         OR (
           $3::uuid IS NULL
           AND organization_id = $2::uuid
           AND (
             (NULLIF($4, '') IS NOT NULL AND lower(btrim(COALESCE(email, ''))) = lower($4))
             OR lower(regexp_replace(btrim(full_name), '\\s+', ' ', 'g')) = $5
           )
         )
       )
     ORDER BY created_at, id
     FOR UPDATE`,
    [
      input.pipelineId,
      input.fields.organizationId || null,
      input.localId || null,
      clean(input.fields.email),
      normalizedName,
    ],
  )
  if (input.localId && !matches.rows.some((row) => String(row.id) === input.localId)) {
    throw new Error('CRM contact was not found')
  }

  const exactEmailMatches = clean(input.fields.email)
    ? matches.rows.filter((row) => normalizedCrmIdentityText(row.email) === normalizedCrmIdentityText(input.fields.email))
    : []
  if (exactEmailMatches.length > 1) throw new Error('Contact email identifies multiple existing contacts')
  const exactNameMatches = matches.rows.filter((row) => (
    normalizedCrmIdentityText(row.full_name) === normalizedName
  ))

  let matchedId = input.localId || aliasContactIds[0] || ''
  const emailMatchId = exactEmailMatches[0] ? String(exactEmailMatches[0].id) : ''
  if (matchedId && emailMatchId && matchedId !== emailMatchId) {
    throw new Error('Contact source alias conflicts with the supplied email')
  }
  if (!matchedId && emailMatchId) matchedId = emailMatchId
  if (!matchedId && clean(input.fields.email)) {
    if (exactNameMatches.length === 1 && !clean(exactNameMatches[0].email)) {
      matchedId = String(exactNameMatches[0].id)
    } else if (exactNameMatches.length > 1) {
      throw new Error('Contact name is ambiguous; select the existing contact before adding an email')
    }
  }
  if (!matchedId && !clean(input.fields.email)) {
    if (exactNameMatches.length === 1) matchedId = String(exactNameMatches[0].id)
    else if (exactNameMatches.length > 1) {
      throw new Error('Contact name is ambiguous; add an email or select the existing contact')
    }
  }

  const existing = matchedId
    ? matches.rows.find((row) => String(row.id) === matchedId)
      || (await client.query<Record<string, unknown>>(
        `SELECT *
         FROM crm_contacts
         WHERE pipeline_id = $1::uuid AND id = $2::uuid
         LIMIT 1
         FOR UPDATE`,
        [input.pipelineId, matchedId],
      )).rows[0]
    : null
  if (matchedId && !existing) throw new Error('Contact identity alias points to a missing contact')
  if (
    existing
    && !input.localId
    && clean(existing.organization_id) !== clean(input.fields.organizationId)
  ) {
    throw new Error('Contact identity alias belongs to a different organization')
  }

  let fields = input.fields
  if (existing && input.fieldMode === 'enrich') {
    const preserve = (column: string, incoming: unknown) => clean(existing[column]) || clean(incoming)
    fields = {
      ...fields,
      priority: preserve('priority', fields.priority),
      firstName: preserve('first_name', fields.firstName),
      lastName: preserve('last_name', fields.lastName),
      fullName: preserve('full_name', fields.fullName),
      contactType: preserve('contact_type', fields.contactType),
      accountManager: preserve('account_manager', fields.accountManager),
      ownerUserReferenceCode: preserve('owner_user_reference_code', fields.ownerUserReferenceCode) || null,
      ownerEmail: preserve('owner_email', fields.ownerEmail) || null,
      ownerDisplayName: preserve('owner_display_name', fields.ownerDisplayName) || null,
      jobTitle: preserve('job_title', fields.jobTitle),
      email: preserve('email', fields.email),
      linkedinUrl: preserve('linkedin_url', fields.linkedinUrl),
      phoneWork: preserve('phone_work', fields.phoneWork),
      phoneMobile: preserve('phone_mobile', fields.phoneMobile),
      address: preserve('primary_address_street', fields.address),
      city: preserve('primary_address_city', fields.city),
      state: preserve('primary_address_state', fields.state),
      postalCode: preserve('primary_address_postal_code', fields.postalCode),
      country: preserve('primary_address_country', fields.country),
      description: preserve('description', fields.description),
      emailOptOut: existing.email_opt_out === true || fields.emailOptOut === true,
      pipelineUser: existing.pipeline_user === true || fields.pipelineUser === true,
    }
  }

  const resolvedAliases = new Map<string, ContactAliasKind>()
  if (rawSourceKey) resolvedAliases.set(rawSourceKey, 'source')
  if (emailIdentity) resolvedAliases.set(emailIdentity, 'former_identity')
  const existingUsedNameIdentity = existing && (
    clean(existing.identity_key) === nameIdentity
    || clean(existing.source_key) === nameIdentity
  )
  if (!clean(input.fields.email) || existingUsedNameIdentity || aliases.rows.some((row) => row.source_key === nameIdentity)) {
    resolvedAliases.set(nameIdentity, 'former_identity')
  }
  return {
    input: { ...input, localId: matchedId || null, fields },
    aliases: [...resolvedAliases].map(([key, kind]) => ({ key, kind })),
  }
}

async function persistContactStageAliases(
  client: PoolClient,
  input: StageContactInput,
  contactId: string,
  aliases: ContactStageResolution['aliases'],
) {
  for (const alias of aliases) {
    if (!alias.key || alias.key.length > 500) throw new Error('Contact source alias is invalid')
    const saved = await client.query<{ contact_id: string }>(
      `INSERT INTO crm_contact_source_aliases (
         pipeline_id, source_key, contact_id, alias_kind,
         source_sheet_id, source_row_number, source_payload, created_by
       )
       VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, $7::jsonb, $8)
       ON CONFLICT (pipeline_id, source_key) DO UPDATE SET
         source_sheet_id = COALESCE(EXCLUDED.source_sheet_id, crm_contact_source_aliases.source_sheet_id),
         source_row_number = COALESCE(EXCLUDED.source_row_number, crm_contact_source_aliases.source_row_number),
         source_payload = EXCLUDED.source_payload
       WHERE crm_contact_source_aliases.contact_id = EXCLUDED.contact_id
       RETURNING contact_id::text`,
      [
        input.pipelineId,
        alias.key,
        contactId,
        alias.kind,
        input.sourceSheetId || null,
        input.sourceRowNumber || null,
        JSON.stringify(input.sourcePayload || {}),
        input.actorEmail,
      ],
    )
    if (!saved.rows[0] || saved.rows[0].contact_id !== contactId) {
      throw new Error('Contact source alias is already assigned to another contact')
    }
  }
}

const REVIEWED_GMAIL_RELATIONSHIPS = Symbol('reviewed-gmail-relationships')
type CrmStageOptions = { preserveInteractionAgent?: boolean; reviewedGmailRelationships?: symbol }

async function normalizeStageCrmRecordInput(
  client: PoolClient,
  input: StageCrmRecordInput,
  options?: CrmStageOptions,
): Promise<StageCrmRecordInput> {
  if (input.entity === 'contacts' && input.createOnly && input.localId) {
    throw new Error('Create-only CRM contact persistence cannot target an existing record')
  }
  if (input.entity === 'contacts') {
    if (input.preserveOwner) return input
    return normalizeStageContactOwner(client, input)
  }
  if (input.entity === 'opportunities') {
    const organization = await client.query<{ name: string; suitecrm_id: string | null }>(
      `SELECT name, suitecrm_id
       FROM crm_organizations
       WHERE pipeline_id = $1::uuid AND id = $2::uuid
       LIMIT 1`,
      [input.pipelineId, input.fields.organizationId || null],
    )
    if (!organization.rows[0]) throw new Error('Opportunity organization was not found')
    return {
      ...input,
      fields: {
        ...input.fields,
        organization: clean(organization.rows[0].name),
        organizationSuiteCrmId: nullable(organization.rows[0].suitecrm_id),
      },
    }
  }
  if (input.entity === 'meetings') {
    const timezone = clean(input.fields.timezone) || 'America/New_York'
    const startsAt = zonedDateTimeToIso(input.fields.startsAt, timezone)
    const endsAt = zonedDateTimeToIso(input.fields.endsAt, timezone)
    if (!startsAt || !endsAt || Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw new Error('CRM meeting time is invalid for the selected timezone')
    }
    const fields = input.fields
    const contactIds = fields.contactIds !== undefined
      ? uniqueUuidList(fields.contactIds)
      : uniqueUuidList(fields.contactId ? [fields.contactId] : [])
    const expectedCount = fields.contactIds !== undefined ? fields.contactIds.length : fields.contactId ? 1 : 0
    if (contactIds.length !== expectedCount) throw new Error('Meeting contact selection is invalid')
    const primaryContactId = fields.contactIds !== undefined ? contactIds[0] || null : fields.contactId || null
    const selected = await client.query<{ id: string; organization_id: string | null }>(
      `SELECT contact.id::text, contact.organization_id::text
       FROM crm_contacts contact
       WHERE contact.pipeline_id = $1::uuid
         AND (contact.id = ANY($2::uuid[]) OR ($3::boolean AND EXISTS (
           SELECT 1 FROM crm_meeting_contacts relationship
           JOIN crm_meetings meeting
             ON meeting.pipeline_id = relationship.pipeline_id AND meeting.id = relationship.meeting_id
           WHERE relationship.pipeline_id = contact.pipeline_id
             AND relationship.contact_id = contact.id
             AND (($4::uuid IS NOT NULL AND meeting.id = $4::uuid)
               OR ($4::uuid IS NULL AND meeting.source_key = $5))
         )))`,
      [input.pipelineId, contactIds, fields.contactIds === undefined, input.localId || null, input.sourceKey],
    )
    if (contactIds.some((id) => !selected.rows.some((contact) => contact.id === id))) {
      throw new Error('Meeting contact selection is invalid')
    }
    const organizationId = fields.organizationId
      || selected.rows.find((contact) => contact.id === primaryContactId)?.organization_id
      || selected.rows[0]?.organization_id
      || null
    if (selected.rows.some((contact) => contact.organization_id !== organizationId)) {
      throw new Error('Meeting contacts must belong to the selected organization')
    }
    const organization = organizationId
      ? await client.query<{ suitecrm_id: string | null }>(
          `SELECT suitecrm_id FROM crm_organizations WHERE pipeline_id = $1::uuid AND id = $2::uuid`,
          [input.pipelineId, organizationId],
        )
      : null
    if (organizationId && !organization?.rows[0]) throw new Error('Meeting organization was not found')
    return {
      ...input,
      fields: {
        ...fields, startsAt, endsAt, timezone, organizationId, contactId: primaryContactId,
        contactIds: fields.contactIds === undefined ? undefined : contactIds,
        organizationSuiteCrmId: organization?.rows[0]?.suitecrm_id || fields.organizationSuiteCrmId || null,
        parentSuiteCrmId: fields.parentSuiteCrmId || organization?.rows[0]?.suitecrm_id || null,
        parentSuiteCrmType: fields.parentSuiteCrmType || (organization?.rows[0]?.suitecrm_id ? 'Accounts' : undefined),
      },
    }
  }
  if (input.entity === 'interactions') {
    let fields = input.fields
    const trustedReview = options?.reviewedGmailRelationships === REVIEWED_GMAIL_RELATIONSHIPS
    const retained = await client.query<Record<string, unknown> & { organization_id: string | null; organization_ids: string[]; contact_ids: string[] }>(
      `SELECT interaction.*, interaction.occurred_at::text AS retained_occurred_at,
         ARRAY(SELECT related.organization_id::text FROM crm_interaction_organizations related
           WHERE related.pipeline_id = interaction.pipeline_id AND related.interaction_id = interaction.id
           ORDER BY related.sort_order, related.organization_id) AS organization_ids,
         ARRAY(SELECT related.contact_id::text FROM crm_interaction_contacts related
           WHERE related.pipeline_id = interaction.pipeline_id AND related.interaction_id = interaction.id
           ORDER BY related.sort_order, related.contact_id) AS contact_ids
       FROM crm_interactions interaction WHERE interaction.pipeline_id = $1::uuid
         AND (($2::uuid IS NOT NULL AND interaction.id = $2::uuid)
           OR ($2::uuid IS NULL AND interaction.source_key = $3)) FOR UPDATE`,
      [input.pipelineId, input.localId || null, input.sourceKey],
    )
    const current = retained.rows[0]
    const retainedOrganizations = current?.organization_ids || []
    const retainedContacts = current?.contact_ids || []
    if (current?.canonical_source_id) {
      if ((fields.interactionType !== undefined && fields.interactionType !== 'email')
        || (fields.suiteCrmModule !== undefined && fields.suiteCrmModule !== 'Emails')) {
        throw new Error('Canonical Email activity type must be preserved')
      }
      if (input.sourceKey !== current.source_key) throw new Error('Canonical Email source identity must be preserved')
      for (const [field, column] of [['providerMessageId','provider_message_id'],['providerThreadId','provider_thread_id']] as const) {
        if (fields[field] !== undefined && (fields[field] || null) !== (current[column] || null)) {
          throw new Error('Canonical Email provider identity must be preserved')
        }
        fields = { ...fields, [field]: current[column] || null }
      }
      if (fields.metadata?.canonicalSourceId !== undefined && fields.metadata.canonicalSourceId !== current.canonical_source_id) {
        throw new Error('Canonical Email source identity must be preserved')
      }
      fields = { ...fields, metadata: { ...(current.metadata as Record<string, unknown> || {}), ...fields.metadata,
        canonicalSourceId: current.canonical_source_id } }
      if ((fields.agentEmail !== undefined && nullable(fields.agentEmail) !== nullable(current.agent_email))
        || (fields.agentName !== undefined && fields.agentName !== String(current.agent_name || ''))
        || (fields.occurredAt !== undefined && fields.occurredAt !== null
          && new Date(fields.occurredAt).getTime() !== new Date(String(current.retained_occurred_at)).getTime())
        || (fields.direction !== undefined && fields.direction !== current.direction)
        || (fields.deliveryStatus !== undefined && fields.deliveryStatus !== current.delivery_status)) {
        throw new Error('Canonical Email historic author, timestamp and transport status must be preserved')
      }
      fields = { ...fields, agentEmail: nullable(current.agent_email), agentName: String(current.agent_name || ''),
        occurredAt: nullable(current.retained_occurred_at), direction: current.direction as CrmInteraction['direction'],
        deliveryStatus: String(current.delivery_status || ''), interactionType: 'email', suiteCrmModule: 'Emails' }
      input = { ...input, sourcePayload: current.source_payload as Record<string, unknown>,
        sourceSheetId: nullable(current.source_sheet_id), sourceRowNumber: current.source_row_number == null ? null : Number(current.source_row_number) }
      for (const [field,column] of [['leadId','lead_id'],['opportunityId','opportunity_id'],['meetingId','meeting_id'],['campaignId','campaign_id']] as const) {
        if (fields[field] !== undefined && (fields[field] || null) !== (current[column] || null)) throw new Error('Canonical Email parent context must be preserved')
        fields = { ...fields, [field]: current[column] || null }
      }
      if (!trustedReview) {
        if ((fields.organizationId !== undefined && fields.organizationId !== current.organization_id)
          || (fields.contactId !== undefined && fields.contactId !== current.contact_id)
          || (fields.contactIds !== undefined && fields.contactIds.join() !== retainedContacts.join())
          || (fields.organizationIds !== undefined && fields.organizationIds.join() !== retainedOrganizations.join())) {
          throw new Error('Canonical Email associations require a reviewed correction')
        }
        fields = { ...fields, organizationId: current.organization_id, organizationIds: retainedOrganizations,
          contactId: nullable(current.contact_id), contactIds: retainedContacts }
      }
    }
    if (retainedOrganizations.length > 1 && !trustedReview) {
      if (current.interaction_type !== 'email' || current.suitecrm_module !== 'Emails') {
        throw new Error('Reviewed multi-company activity requires an existing native Email')
      }
      if (input.sourceKey !== current.source_key) throw new Error('Reviewed interaction source identity must be preserved')
      if (fields.organizationId !== undefined && fields.organizationId !== current.organization_id) {
        throw new Error('Reviewed interaction primary organization cannot be changed')
      }
      fields = { ...fields, organizationId: current.organization_id,
        contactIds: fields.contactIds ?? retainedContacts,
        metadata: { ...(current.metadata as Record<string, unknown>), ...fields.metadata },
        description: fields.description ?? String(current.description ?? ''),
        occurredAt: fields.occurredAt === undefined ? nullable(current.retained_occurred_at) : fields.occurredAt,
        direction: fields.direction ?? current.direction as CrmInteraction['direction'],
        deliveryStatus: fields.deliveryStatus ?? String(current.delivery_status ?? ''),
      }
      if ((fields.agentEmail !== undefined && nullable(fields.agentEmail) !== nullable(current.agent_email))
        || (fields.agentName !== undefined && fields.agentName !== (current.agent_name || ''))) {
        throw new Error('Reviewed email historic agent assignment must be preserved')
      }
      fields = { ...fields, agentEmail: nullable(current.agent_email), agentName: String(current.agent_name ?? '') }
      input = { ...input, sourcePayload: current.source_payload as Record<string, unknown>,
        sourceSheetId: nullable(current.source_sheet_id), sourceRowNumber: current.source_row_number == null ? null : Number(current.source_row_number) }
      if (fields.contactIds!.join() !== retainedContacts.join()
        || (fields.contactId !== undefined && fields.contactId !== current.contact_id)) {
        throw new Error('Reviewed interaction contacts must be preserved')
      }
      for (const [field, column] of [
        ['leadId', 'lead_id'], ['opportunityId', 'opportunity_id'], ['meetingId', 'meeting_id'], ['campaignId', 'campaign_id'],
        ['providerMessageId', 'provider_message_id'], ['providerThreadId', 'provider_thread_id'],
      ] as const) {
        if (fields[field] !== undefined && (fields[field] || null) !== (current[column] || null)) {
          throw new Error('Reviewed interaction provider identity and parent context must be preserved')
        }
        fields = { ...fields, [field]: current[column] || null }
      }
      if ((fields.interactionType !== undefined && fields.interactionType !== 'email')
        || (fields.suiteCrmModule !== undefined && fields.suiteCrmModule !== 'Emails')) {
        throw new Error('Reviewed multi-company email cannot change activity type')
      }
      fields = { ...fields, interactionType: 'email', suiteCrmModule: 'Emails' }
    }
    const requestedOrganizations = fields.organizationIds === undefined ? undefined : uniqueUuidList(fields.organizationIds)
    if (requestedOrganizations && requestedOrganizations.length !== fields.organizationIds?.length) {
      throw new Error('Interaction organization selection is invalid')
    }
    if (!trustedReview && requestedOrganizations && requestedOrganizations.some((id) => (
      id !== fields.organizationId && !retainedOrganizations.includes(id)
    ))) throw new Error('Additional interaction organizations require reviewed Gmail recovery')
    if (!trustedReview && retainedOrganizations.length > 1 && requestedOrganizations
      && (requestedOrganizations.length !== retainedOrganizations.length
        || requestedOrganizations.some((id, index) => id !== retainedOrganizations[index]))) {
      throw new Error('Reviewed interaction organizations must be preserved')
    }
    const contactIds = fields.contactIds !== undefined
      ? uniqueUuidList(fields.contactIds)
      : uniqueUuidList(fields.contactId ? [fields.contactId] : [])
    const expectedContactCount = fields.contactIds !== undefined
      ? fields.contactIds.length
      : fields.contactId
        ? 1
        : 0
    if (contactIds.length !== expectedContactCount) {
      throw new Error('Interaction contact selection is invalid')
    }
    const primaryContactId = contactIds[0] || null
    const agentEmail = clean(fields.agentEmail).toLowerCase()
    const agentLookup = agentEmail || clean(fields.agentName)
    const preserveAgent = options?.preserveInteractionAgent === true || retainedOrganizations.length > 1 || Boolean(current?.canonical_source_id)
    const agent = !preserveAgent && agentLookup
      ? await client.query<{ email: string; display_name: string | null; suitecrm_user_id: string | null }>(
          `SELECT app_user.email, app_user.display_name, app_user.suitecrm_user_id
           FROM app_users app_user
           JOIN pipeline_spaces pipeline ON pipeline.id = $1::uuid
           LEFT JOIN pipeline_space_members membership
             ON membership.pipeline_id = pipeline.id
            AND membership.user_email = app_user.email
           WHERE (app_user.email = lower($2) OR lower(COALESCE(app_user.display_name, '')) = lower($2))
             AND app_user.status = 'active'
             AND app_user.crm_user_enabled = true
             AND app_user.reference_code IS NOT NULL
             AND (pipeline.owner_email = app_user.email OR membership.user_email IS NOT NULL)
           ORDER BY app_user.email
           LIMIT 2`,
          [input.pipelineId, agentLookup],
        )
      : null
    if ((agent?.rows.length || 0) > 1) throw new Error('Interaction agent mapping is ambiguous')
    if (!preserveAgent && agentEmail && !agent?.rows[0]) {
      throw new Error('Interaction agent must be an active ClawPilot user with pipeline access')
    }
    const relationship = await client.query<{
      organization_id: string | null
      organization_suitecrm_id: string | null
      contact_suitecrm_id: string | null
      contact_organization_id: string | null
      lead_suitecrm_id: string | null
      opportunity_suitecrm_id: string | null
    }>(
      `WITH resolved AS (
         SELECT COALESCE(
           $2::uuid,
           (SELECT organization_id FROM crm_contacts WHERE pipeline_id = $1::uuid AND id = $3::uuid),
           (SELECT organization_id FROM crm_leads WHERE pipeline_id = $1::uuid AND id = $4::uuid),
           (SELECT organization_id FROM crm_opportunities WHERE pipeline_id = $1::uuid AND id = $5::uuid),
           (SELECT organization_id FROM crm_meetings WHERE pipeline_id = $1::uuid AND id = $6::uuid)
         ) AS organization_id
       )
       SELECT organization.id::text AS organization_id,
         organization.suitecrm_id AS organization_suitecrm_id,
         contact.suitecrm_id AS contact_suitecrm_id,
         contact.organization_id::text AS contact_organization_id,
         lead.suitecrm_id AS lead_suitecrm_id,
         opportunity.suitecrm_id AS opportunity_suitecrm_id
       FROM resolved
       LEFT JOIN crm_organizations organization
         ON organization.pipeline_id = $1::uuid
        AND organization.id = resolved.organization_id
       LEFT JOIN crm_contacts contact
         ON contact.pipeline_id = $1::uuid
        AND contact.id = $3::uuid
       LEFT JOIN crm_leads lead
         ON lead.pipeline_id = $1::uuid
        AND lead.id = $4::uuid
       LEFT JOIN crm_opportunities opportunity
         ON opportunity.pipeline_id = $1::uuid
        AND opportunity.id = $5::uuid`,
      [
        input.pipelineId,
        fields.organizationId || null,
        primaryContactId,
        fields.leadId || null,
        fields.opportunityId || null,
        fields.meetingId || null,
      ],
    )
    const organization = relationship.rows[0]
    const organizationIds = trustedReview ? requestedOrganizations || []
      : retainedOrganizations.length > 1 ? retainedOrganizations
        : organization?.organization_id ? [organization.organization_id] : []
    if (trustedReview && (!organizationIds.length || organizationIds[0] !== organization?.organization_id)) {
      throw new Error('Reviewed interaction primary organization is invalid')
    }
    if (contactIds.length > 0) {
      const selectedContacts = await client.query<{ id: string; organization_id: string | null }>(
        `SELECT id::text, organization_id::text
         FROM crm_contacts
         WHERE pipeline_id = $1::uuid
           AND id = ANY($2::uuid[])`,
        [input.pipelineId, contactIds],
      )
      if (selectedContacts.rowCount !== contactIds.length) {
        throw new Error('Interaction contact selection is invalid')
      }
      if (
        organization?.organization_id
        && selectedContacts.rows.some((contact) => contact.organization_id !== organization.organization_id
          && !(organizationIds.includes(contact.organization_id || '')
            && (trustedReview || retainedContacts.includes(contact.id))))
      ) {
        throw new Error('Interaction contacts must belong to the selected organization')
      }
    }
    const interactionType = normalizedInteractionType(fields.interactionType) || 'note'
    const suiteCrmModule = interactionSuiteCrmModule({ ...fields, interactionType })
    const occurredAt = suiteCrmModule === 'Calls' || suiteCrmModule === 'Meetings'
      ? isoTimestamp(fields.occurredAt) || new Date().toISOString()
      : isoTimestamp(fields.occurredAt)
    const parentSuiteCrmId = organization?.opportunity_suitecrm_id
      || organization?.lead_suitecrm_id
      || organization?.organization_suitecrm_id
      || fields.parentSuiteCrmId
      || null
    const parentSuiteCrmType = organization?.opportunity_suitecrm_id
      ? 'Opportunities' as const
      : organization?.lead_suitecrm_id
        ? 'Leads' as const
        : organization?.organization_suitecrm_id
          ? 'Accounts' as const
          : fields.parentSuiteCrmType
    return {
      ...input,
      fields: {
        ...fields,
        interactionType,
        suiteCrmModule,
        activityStatus: interactionActivityStatus({ ...fields, interactionType, suiteCrmModule }),
        durationMinutes: suiteCrmModule === 'Calls' || suiteCrmModule === 'Meetings'
          ? interactionDurationMinutes(fields)
          : null,
        occurredAt,
        direction: suiteCrmModule === 'Calls' && fields.direction !== 'inbound'
          ? 'outbound'
          : fields.direction,
        contactId: primaryContactId,
        contactIds: fields.contactIds === undefined ? undefined : contactIds,
        agentEmail: preserveAgent ? fields.agentEmail ?? null : agent?.rows[0]?.email || null,
        agentName: preserveAgent ? fields.agentName : agent?.rows[0]
          ? clean(agent.rows[0].display_name) || agent.rows[0].email
          : fields.agentName,
        // Participant-only enrichment must neither resolve a historic name to
        // a new agent nor emit an assignment change to the provider.
        agentSuiteCrmUserId: preserveAgent ? null : agent?.rows[0]?.suitecrm_user_id || null,
        organizationId: organization?.organization_id || null,
        organizationIds,
        contactSuiteCrmId: organization?.contact_suitecrm_id || null,
        parentSuiteCrmId,
        parentSuiteCrmType,
      },
    }
  }
  return input
}

type StagedCrmRecord<SuiteCrmId = string> = {
  id: string
  suiteCrmId: SuiteCrmId
  referenceCode: string
  shortUrl: string | null
  sourceHash: string
}

/** Tombstones are durable identities, not rows which a stale workbook may
 * recreate. This lookup deliberately includes archived rows and source aliases. */
async function retainedCrmIdentityTombstone(client: PoolClient, input: StageCrmRecordInput) {
  if (input.entity !== 'organizations' && input.entity !== 'contacts') return null
  const table = ENTITY_TABLE[input.entity]
  const identity = input.entity === 'organizations'
    ? clean(input.identityKeyOverride) || organizationIdentityKey(input.fields)
    : contactIdentityKey(input.fields)
  const keys = [...new Set([identity, clean(input.sourceKey)].filter(Boolean))]
  const selected = await client.query<{
    id: string; suitecrm_id: string | null; reference_code: string; source_hash: string
    source_payload: Record<string, unknown> | null
  }>(`SELECT id::text, suitecrm_id, reference_code, source_hash, source_payload
    FROM ${table}
    WHERE pipeline_id=$1::uuid AND (
      ($2::uuid IS NOT NULL AND id=$2::uuid)
      OR ($2::uuid IS NULL AND (identity_key=ANY($3::text[]) OR source_key=ANY($3::text[])
        ${input.entity === 'contacts' ? `OR id IN (SELECT contact_id FROM crm_contact_source_aliases
          WHERE pipeline_id=$1::uuid AND source_key=ANY($3::text[]))` : ''}))
    ) ORDER BY id FOR UPDATE`, [input.pipelineId, input.localId || null, keys])
  const archived = selected.rows.filter(row => ['true', '1', 'yes'].includes(String(row.source_payload?.archived ?? '').toLowerCase()))
  if (!archived.length) return null
  if (selected.rows.length !== 1 || input.createOnly) throw new Error('CRM identity is deleted; it cannot be recreated by an import')
  const row = archived[0]
  if (!row.suitecrm_id) throw new Error('Deleted CRM identity has no native binding')
  return { id: row.id, suiteCrmId: row.suitecrm_id, referenceCode: row.reference_code, sourceHash: row.source_hash, shortUrl: null }
}

export function stageCrmRecordWithClient(
  client: PoolClient,
  rawInput: Exclude<StageCrmRecordInput, StageInteractionInput>,
  options?: CrmStageOptions,
): Promise<StagedCrmRecord>
export function stageCrmRecordWithClient(
  client: PoolClient,
  rawInput: StageCrmRecordInput,
  options?: CrmStageOptions,
): Promise<StagedCrmRecord<string | null>>
export async function stageCrmRecordWithClient(client: PoolClient, rawInput: StageCrmRecordInput,
  options?: CrmStageOptions) {
  // Interaction upserts mention native identity/inventory columns even when
  // only content changes. Take control before normalization takes source or
  // authority locks; callers that already lock rows must do this at entry too.
  // The DB guard compares actual inventory changes, so content edits stay live.
  if (['interactions', 'organizations', 'contacts'].includes(rawInput.entity)) await lockCrmNativeEmailAuthorityWithClient(client)
  const emailAudienceMode = rawInput.entity === 'interactions'
    ? await reviewedEmailAudienceModeUnderControlWithClient(client,
      interactionSuiteCrmModule(rawInput.fields) === 'Emails' ? rawInput.pipelineId : undefined) : undefined
  if (rawInput.entity === 'organizations' || rawInput.entity === 'contacts') {
    await lockCrmMutation(client, `crm-record-lifecycle:${rawInput.pipelineId}`)
    const retained = await retainedCrmIdentityTombstone(client, rawInput)
    if (retained) return retained
  }
  let input = await normalizeStageCrmRecordInput(client, rawInput, options)
  let contactAliases: ContactStageResolution['aliases'] = []
  if (input.entity === 'contacts' && !input.createOnly) {
    const contactResolution = await resolveContactStageIdentity(client, input)
    input = contactResolution.input
    contactAliases = contactResolution.aliases
    const retained = await retainedCrmIdentityTombstone(client, input)
    if (retained) return retained
  }
  const identityKey = input.entity === 'organizations'
    ? clean(input.identityKeyOverride)
      || organizationIdentityKey(input.fields)
    : input.entity === 'contacts'
      ? contactIdentityKey(input.fields)
      : null
  if (
    input.entity === 'organizations'
    && input.identityKeyOverride
    && !input.createOnly
  ) {
    throw new Error(
      'A custom CRM organization identity requires create-only persistence',
    )
  }
  if (
    input.entity === 'organizations'
    && input.createOnly
    && input.localId
  ) {
    throw new Error(
      'Create-only CRM organization persistence cannot target an existing record',
    )
  }
  const sourceKey = identityKey || clean(input.sourceKey)
  if (!sourceKey || sourceKey.length > 500) throw new Error('CRM source key is invalid')
  const suiteCrmId = (
    input.entity === 'organizations' && input.fields.workspaceOrganizationId
  ) || (
    input.entity === 'contacts' && input.fields.appUserEmail
  )
    ? stableGlobalSuiteCrmId(input.entity, sourceKey)
    : stableSuiteCrmId(input.pipelineId, input.entity, sourceKey)
  let previousSuiteCrmModule: SuiteCrmInteractionModule | null | undefined
  if (input.entity === 'interactions') {
    const previous = await client.query<{
      id: string
      suitecrm_id: string | null
      reference_code: string
      source_hash: string
      source_payload: Record<string, unknown> | null
      metadata: Record<string, unknown> | null
      suitecrm_module: SuiteCrmInteractionModule | null
    }>(
      `SELECT id::text, suitecrm_id, reference_code, source_hash, source_payload, suitecrm_module, metadata
       FROM crm_interactions
       WHERE pipeline_id = $1::uuid
         AND (
           ($2::uuid IS NOT NULL AND id = $2::uuid)
           OR ($2::uuid IS NULL AND source_key = $3)
         )
       LIMIT 1
       FOR UPDATE`,
      [input.pipelineId, input.localId || null, sourceKey],
    )
    const existing = previous.rows[0]
    for (const key of ['suiteCrmEmailProjection', 'canonicalSourceId', 'inboundMessageId'] as const) {
      const retainedValue = existing?.metadata?.[key]
      const suppliedValue = input.fields.metadata?.[key]
      if (key === 'suiteCrmEmailProjection' && suppliedValue !== undefined
        && crmSourceHash(suppliedValue) !== crmSourceHash(retainedValue ?? null)) {
        throw new Error('Native Email projection receipts cannot be supplied by a CRM write')
      }
      if (retainedValue !== undefined) {
        if (suppliedValue !== undefined && crmSourceHash(suppliedValue) !== crmSourceHash(retainedValue)) {
          throw new Error('Canonical Email source identity must be preserved')
        }
        input = { ...input, fields: { ...input.fields, metadata: { ...input.fields.metadata, [key]: retainedValue } } }
      }
    }
    if (options?.reviewedGmailRelationships !== REVIEWED_GMAIL_RELATIONSHIPS) {
      const receipt = input.fields.metadata?.reviewedGmailRecovery
      if (receipt !== undefined && crmSourceHash(receipt) !== crmSourceHash(existing?.metadata?.reviewedGmailRecovery ?? null)) {
        throw new Error('Reviewed Gmail recovery metadata cannot be supplied by a generic CRM write')
      }
      if (existing?.metadata?.reviewedGmailRecovery !== undefined) {
        input = { ...input, fields: { ...input.fields,
          metadata: { ...input.fields.metadata, reviewedGmailRecovery: existing.metadata.reviewedGmailRecovery } } }
      }
    }
    if (existing) {
      previousSuiteCrmModule = existing.suitecrm_module
      // A sync snapshot may predate an archive. Check the locked row, matching
      // activeCrmRecordSql, before any upsert, outbox, or short-link reactivation.
      if (['true', '1', 'yes'].includes(String(existing.source_payload?.archived ?? '').toLowerCase())) {
        return {
          id: existing.id,
          suiteCrmId: existing.suitecrm_id,
          referenceCode: existing.reference_code,
          shortUrl: null,
          sourceHash: existing.source_hash,
        }
      }
    }
  }
  const sourceHash = stagedCrmSourceHash(input)
  let row: { id: string; suitecrm_id: string; reference_code: string }
  switch (input.entity) {
    case 'organizations':
      row = await stageOrganization(client, input, suiteCrmId, sourceHash, sourceKey)
      break
    case 'contacts':
      row = await stageContact(client, input, suiteCrmId, sourceHash, sourceKey)
      await persistContactStageAliases(client, input, row.id, contactAliases)
      break
    case 'products':
      row = await stageProduct(client, input, suiteCrmId, sourceHash)
      break
    case 'leads':
      row = await stageLead(client, input, suiteCrmId, sourceHash)
      break
    case 'opportunities':
      row = await stageOpportunity(client, input, suiteCrmId, sourceHash)
      break
    case 'meetings':
      row = await stageMeeting(client, input, suiteCrmId, sourceHash)
      break
    case 'campaigns':
      row = await stageCampaign(client, input, suiteCrmId, sourceHash)
      break
    case 'interactions':
      row = await stageInteraction(client, input, suiteCrmId, sourceHash)
      break
  }
  const demoWorkspace = await client.query<{ is_demo: boolean }>(
    `SELECT COALESCE(wo.is_demo, false) AS is_demo
     FROM pipeline_spaces ps
     LEFT JOIN workspace_organizations wo ON wo.id = ps.workspace_organization_id
     WHERE ps.id = $1::uuid
     LIMIT 1`,
    [input.pipelineId],
  )
  const emitSuiteCrmOutbox = input.emitSuiteCrmOutbox !== false
    && demoWorkspace.rows[0]?.is_demo !== true
  let suiteCrmOutboxKey: string | null = null
  if (emitSuiteCrmOutbox) {
    suiteCrmOutboxKey = await enqueueSuiteCrmRecord(
      client,
      input,
      row.id,
      row.suitecrm_id,
      row.reference_code,
      sourceHash,
      previousSuiteCrmModule,
      emailAudienceMode,
    )
    if (input.entity === 'interactions' && !interactionSuiteCrmModule(input.fields) && !suiteCrmOutboxKey) {
      await client.query(
        `UPDATE crm_interactions
         SET sync_status = 'synced', sync_error = NULL, suitecrm_synced_at = now(), updated_at = now()
         WHERE id = $1::uuid`,
        [row.id],
      )
    }
  } else {
    const table = ENTITY_TABLE[input.entity]
    await client.query(
      `UPDATE ${table}
       SET sync_status = 'synced', sync_error = NULL, suitecrm_synced_at = now(), updated_at = now()
       WHERE id = $1::uuid`,
      [row.id],
    )
  }
  const title = clean('name' in input.fields ? input.fields.name : 'fullName' in input.fields
    ? input.fields.fullName : 'subject' in input.fields ? input.fields.subject : row.reference_code)
  const shortUrl = await ensureCrmReferenceShortLink(client, {
    pipelineId: input.pipelineId,
    entity: input.entity,
    referenceCode: row.reference_code,
    title: title || row.reference_code,
  })
  if (suiteCrmOutboxKey) {
    await recordAuditEvent({
      actor: input.actorEmail,
      eventType: 'crm.record.staged',
      aggregateType: `crm_${input.entity}`,
      aggregateId: row.id,
      eventKey: `crm-stage:${suiteCrmOutboxKey}`,
      payload: {
        pipelineId: input.pipelineId,
        sourceKey,
        referenceCode: row.reference_code,
        recordTitle: title || row.reference_code,
        message: `${title || row.reference_code} queued for CRM synchronization`,
      },
    }, client)
  }
  return {
    id: row.id,
    suiteCrmId: row.suitecrm_id,
    referenceCode: row.reference_code,
    shortUrl,
    sourceHash,
  }
}

export function stageCrmRecordInPostgres(
  input: Exclude<StageCrmRecordInput, StageInteractionInput>,
): Promise<StagedCrmRecord>
export function stageCrmRecordInPostgres(input: StageCrmRecordInput): Promise<StagedCrmRecord<string | null>>
export async function stageCrmRecordInPostgres(input: StageCrmRecordInput) {
  const staged = await withTransaction((client) => stageCrmRecordWithClient(client, input))
  if (input.entity === 'products') {
    await syncPipelineProductDropdownCatalogInPostgres({
      pipelineId: input.pipelineId,
      actorEmail: input.actorEmail,
    })
  }
  return staged
}

/** A verified ordinary Gmail message can have several CRM companies, but only
 * in the opted-in BPO workspace. The generic CRM stage API cannot grant this
 * authority. Recompute the complete scope under the same transaction that
 * binds the one canonical interaction and queues its native projection. */
export async function stageOrdinarySharedGmailInteractionInPostgres(input: {
  interaction: StageInteractionInput
  mailboxId: string
  targets: Array<{ id: string; referenceCode: string; email: string; organizationId: string }>
  expectedExistingInteractionId: string | null
}): Promise<{ id: string; inserted: boolean }> {
  const { interaction, mailboxId, targets, expectedExistingInteractionId } = input
  const { pipelineId, actorEmail, fields } = interaction
  const sourceId = clean(fields.metadata?.canonicalSourceId), inboundId = clean(fields.metadata?.inboundMessageId)
  const messageId = fields.providerMessageId, threadId = fields.providerThreadId || null
  const refuse = () => new Error('Ordinary shared Gmail participant evidence is unavailable or conflicts with retained CRM records')
  const targetIds = uniqueUuidList(targets.map(target => target.id))
  const accountIds = uniqueUuidList(targets.map(target => target.organizationId))
  if (!messageId || !sharedSuiteCrmEmailScope(pipelineId) || interaction.entity !== 'interactions'
    || interaction.localId || interaction.emitSuiteCrmOutbox === false
    || fields.interactionType !== 'email' || interactionSuiteCrmModule(fields) !== 'Emails'
    || fields.leadId || fields.opportunityId || fields.meetingId || fields.campaignId
    || fields.metadata?.reviewedGmailRecovery !== undefined || fields.metadata?.suiteCrmEmailProjection !== undefined
    || interaction.sourcePayload?.source !== 'gmail-inbound' || interaction.sourcePayload?.matchedBy !== 'participant-email'
    || fields.metadata?.source !== 'gmail-inbound' || fields.metadata?.matchedBy !== 'participant-email'
    || fields.agentEmail !== actorEmail || targets.length > 25 || targetIds.length !== targets.length
    || accountIds.length < 2 || targets.some(target => !accountIds.includes(target.organizationId))
    || uniqueUuidList([sourceId, inboundId, mailboxId]).length !== 3) throw refuse()

  return withTransaction(async client => {
    await lockCrmNativeEmailAuthorityWithClient(client)
    if (await reviewedEmailAudienceModeUnderControlWithClient(client, pipelineId) !== 'shared') throw refuse()
    await sharedSuiteCrmEmailScopeWithClient(client, pipelineId)
    // The same owner must still have an active membership in the target
    // workspace. Other workspaces are included only in ambiguity detection.
    const eligible = await client.query<{ id: string }>(`SELECT pipeline.id::text
      FROM pipeline_spaces pipeline JOIN app_users owner_user ON owner_user.email=pipeline.owner_email AND owner_user.status='active'
      JOIN app_user_organization_memberships membership ON membership.organization_id=pipeline.workspace_organization_id
        AND membership.user_email=pipeline.owner_email AND membership.status='active'
      WHERE pipeline.owner_email=$1 AND NOT pipeline.reference_access_disabled
      ORDER BY pipeline.id FOR SHARE OF pipeline,owner_user,membership`, [actorEmail])
    if (!eligible.rows.some(row => row.id === pipelineId)) throw refuse()
    // Keep the ordinary source-intake and canonical-placement serialization
    // fences. No legacy row is upgraded or adopted by this path.
    await lockCrmMutation(client, `crm-email-intake:${actorEmail}:${messageId}`)
    await lockCrmMutation(client, `crm-email-source:${mailboxId}:${messageId}`)
    await lockCrmMutation(client, `crm-canonical-email-placement:${sourceId}`)
    const sources = await client.query<{ id: string; mailbox_id: string; owner_email: string; provider_message_id: string
      provider_thread_id: string | null; intake_pipeline_id: string; intake_workspace_id: string; evidence_hash: string
      observed_connection_id: string; observed_account_email: string }>(
      `SELECT id::text,mailbox_id::text,owner_email,provider_message_id,provider_thread_id,
         intake_pipeline_id::text,intake_workspace_id::text,evidence_hash,observed_connection_id,observed_account_email FROM crm_email_sources
       WHERE lower(btrim(provider_message_id))=lower($1::text) AND (owner_email=$2 OR mailbox_id=$3::uuid)
       ORDER BY id LIMIT 2 FOR SHARE`, [messageId, actorEmail, mailboxId])
    const source = sources.rows[0]
    if (sources.rows.length !== 1 || source.id !== sourceId || source.mailbox_id !== mailboxId
      || source.owner_email !== actorEmail || source.provider_message_id !== messageId || source.provider_thread_id !== threadId) throw refuse()
    const mailbox = await client.query<{ provider_account_id: string; account_email: string; connection_id: string; verified_at: string }>(
      `SELECT mailbox.provider_account_id,binding.account_email,binding.connection_id,
         to_char(binding.verified_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS verified_at
       FROM crm_email_mailboxes mailbox JOIN crm_email_mailbox_bindings binding
         ON binding.mailbox_id=mailbox.id AND binding.owner_email=mailbox.owner_email
       JOIN user_maton_connections connection ON connection.owner_email=binding.owner_email
         AND connection.connection_id=binding.connection_id AND connection.app='google-mail'
         AND connection.source='maton' AND connection.status='ACTIVE' AND connection.is_selected
       WHERE mailbox.id=$1::uuid AND mailbox.owner_email=$2 AND mailbox.provider='gmail'
         AND lower(btrim(binding.account_email))=lower(btrim(connection.account_email))
         AND COALESCE((to_jsonb(connection)->>'remote_updated_at')::timestamptz,'-infinity')<=binding.verified_at
       ORDER BY binding.connection_id LIMIT 2 FOR SHARE OF mailbox,binding,connection`, [mailboxId, actorEmail])
    if (mailbox.rows.length !== 1) throw refuse()
    const binding = mailbox.rows[0]
    if (interaction.sourceKey !== gmailMessageSourceKey({ version: 1, provider: 'gmail', mailboxId,
      providerAccountId: binding.provider_account_id, accountEmail: binding.account_email,
      verifiedAt: binding.verified_at, verifiedConnectionId: binding.connection_id }, messageId)) throw refuse()
    const cache = await client.query<Record<string, unknown>>(`SELECT message.*,
        intake.workspace_organization_id::text AS retained_intake_workspace FROM crm_inbound_messages message
      JOIN pipeline_spaces intake ON intake.id=message.pipeline_id AND intake.owner_email=message.owner_email
      WHERE message.owner_email=$1 AND lower(btrim(message.external_message_id))=lower($2::text)
      ORDER BY message.id LIMIT 2 FOR UPDATE OF message FOR SHARE OF intake`, [actorEmail, messageId])
    const cached = cache.rows[0]
    if (cache.rows.length !== 1 || cached.id !== inboundId || cached.external_message_id !== messageId
      || cached.external_thread_id !== threadId || cached.mailbox_id !== mailboxId || cached.canonical_source_id !== sourceId
      || cached.pipeline_id !== source.intake_pipeline_id || cached.retained_intake_workspace !== source.intake_workspace_id) throw refuse()
    const raw = cached.raw_metadata as Record<string, unknown> | undefined
    const provenance = raw?.intakeProvenance as Record<string, unknown> | undefined
    if (raw?.provider !== 'gmail' || raw.identityStatus !== 'verified' || raw.archiveIntake !== false
      || !Array.isArray(raw.labelIds) || raw.labelIds.some(label => typeof label !== 'string'
        || ['DRAFT', 'SPAM', 'TRASH'].includes(label))
      || provenance?.provider !== 'gmail' || provenance.ownerEmail !== actorEmail
      || provenance.providerAccountId !== binding.provider_account_id || provenance.evidenceHash !== source.evidence_hash
      || provenance.intakePipelineId !== source.intake_pipeline_id || provenance.intakeWorkspaceOrganizationId !== source.intake_workspace_id
      || provenance.observedConnectionId !== source.observed_connection_id || provenance.accountEmail !== source.observed_account_email) throw refuse()
    const evidence = retainedGmailMessageEvidence(cached), headers = evidence.emailAddressHeaders
    const sender = headers.from?.[0]?.address
    const sent = raw.labelIds.includes('SENT')
    if (source.evidence_hash !== gmailEvidenceHash(evidence) || headers.from?.length !== 1 || sender !== evidence.senderEmail
      || evidence.markerReferences.length || isoTimestamp(fields.occurredAt) !== evidence.receivedAt
      || fields.direction !== (sent ? 'outbound' : 'inbound') || fields.deliveryStatus !== (sent ? 'sent' : 'received')) throw refuse()
    const aliases = await client.query<{ account_email: string; identity_email: string }>(`SELECT account_email,identity_email
      FROM organization_communication_bindings WHERE credential_owner_email=$1 AND maton_connection_id=$2
        AND app='google-mail' AND status='active' AND verified_at IS NOT NULL FOR SHARE`, [actorEmail, binding.connection_id])
    const excluded = new Set([actorEmail, binding.account_email, ordinaryGmailArchiveAddress(), ...(sent ? [sender] : []),
      ...aliases.rows.flatMap(row => [row.account_email,row.identity_email])].map(value => clean(value).toLowerCase()))
    const participants = [...new Set(['from','to','cc','bcc'].flatMap(kind =>
      (headers[kind as 'from' | 'to' | 'cc' | 'bcc'] || []).map(address => address.address.toLowerCase())))].filter(email => !excluded.has(email)).sort()
    for (const email of participants) await lockCrmMutation(client, `crm-participant:${actorEmail}:${email}`)
    const candidates = await client.query<{ id: string; pipeline_id: string; organization_id: string | null;
      reference_code: string; email: string; entity: string }>(
      crmParticipantEmailCandidatesSql(), [eligible.rows.map(row => row.id), participants])
    if (candidates.rows.length !== targets.length || new Set(candidates.rows.map(row => row.email)).size !== targets.length
      || candidates.rows.some(row => row.pipeline_id !== pipelineId || row.entity !== 'contacts'
        || !targets.some(target => target.id === row.id && target.referenceCode === row.reference_code
          && target.organizationId === row.organization_id && target.email === row.email))) throw refuse()
    const contacts = await client.query<{ id: string; organization_id: string | null; reference_code: string; email: string;
      suitecrm_id: string | null; active: boolean }>(`SELECT id::text,organization_id::text,reference_code,
        lower(btrim(email)) AS email,suitecrm_id,${activeCrmRecordSql('contact')} AS active
      FROM crm_contacts contact WHERE pipeline_id=$1::uuid AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE`, [pipelineId, targetIds])
    const accounts = await client.query<{ id: string; reference_code: string; account_type: string | null; suitecrm_id: string | null; active: boolean }>(
      `SELECT id::text,reference_code,account_type,suitecrm_id,${activeCrmRecordSql('organization')} AS active
       FROM crm_organizations organization WHERE pipeline_id=$1::uuid AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE`, [pipelineId, accountIds])
    const distinctNative = (rows: Array<{ suitecrm_id: string | null; active: boolean }>) => rows.every(row =>
      row.active && /^[a-z0-9][a-z0-9-]{0,35}$/i.test(row.suitecrm_id || ''))
      && new Set(rows.map(row => row.suitecrm_id?.toLowerCase())).size === rows.length
    if (contacts.rows.length !== targetIds.length || accounts.rows.length !== accountIds.length
      || !distinctNative(contacts.rows) || !distinctNative(accounts.rows) || targets.some(target =>
        !contacts.rows.some(row => row.id === target.id && row.reference_code === target.referenceCode
          && row.email === target.email && row.organization_id === target.organizationId))) throw refuse()
    const primary = orderOrdinarySharedGmailContacts(targets, new Map(accounts.rows.map(row => [row.id,row.account_type])), sender || '')[0]
    if (!primary) throw refuse()
    const orgs = [primary.organizationId, ...accountIds.filter(id => id !== primary.organizationId).sort()]
    const people = [primary.id, ...targetIds.filter(id => id !== primary.id).sort()]
    if (fields.organizationId !== primary.organizationId || fields.organizationIds?.join() !== orgs.join()
      || fields.contactIds?.join() !== people.join() || (fields.contactId != null && fields.contactId !== primary.id)) throw refuse()

    const previous = await client.query<Record<string, unknown> & { id: string; organization_ids: string[]; contact_ids: string[] }>(
      `SELECT existing.*,existing.occurred_at::text AS retained_occurred_at,
         ARRAY(SELECT related.organization_id::text FROM crm_interaction_organizations related
           WHERE related.pipeline_id=existing.pipeline_id AND related.interaction_id=existing.id
           ORDER BY related.sort_order,related.organization_id) AS organization_ids,
         ARRAY(SELECT related.contact_id::text FROM crm_interaction_contacts related
           WHERE related.pipeline_id=existing.pipeline_id AND related.interaction_id=existing.id
           ORDER BY related.sort_order,related.contact_id) AS contact_ids
       FROM crm_interactions existing JOIN pipeline_spaces placement ON placement.id=existing.pipeline_id
       WHERE existing.canonical_source_id=$3::uuid
         OR (existing.pipeline_id=$1::uuid AND existing.source_key=$5)
         OR (placement.owner_email=$2 AND lower(btrim(existing.provider_message_id))=lower($4::text))
       ORDER BY existing.id LIMIT 2 FOR UPDATE OF existing`, [pipelineId, actorEmail, sourceId, messageId, interaction.sourceKey])
    const current = previous.rows[0]
    if (previous.rows.length > 1 || (expectedExistingInteractionId && current?.id !== expectedExistingInteractionId)
      || (cached.interaction_id && current?.id !== cached.interaction_id)) throw refuse()
    const retainedLinks = await client.query<{ reference_code: string; aggregate_type: string; aggregate_id: string; interaction_id: string | null }>(
      `SELECT reference_code,aggregate_type,aggregate_id::text,interaction_id::text FROM crm_inbound_message_links
       WHERE inbound_message_id=$1::uuid ORDER BY reference_code FOR UPDATE`, [inboundId])
    if (retainedLinks.rows.some(link => link.interaction_id !== current?.id || !(
      (link.aggregate_type === 'crm_contacts' && targets.some(target => target.referenceCode === link.reference_code && target.id === link.aggregate_id))
      || (link.aggregate_type === 'crm_organizations' && accounts.rows.some(account => account.reference_code === link.reference_code && account.id === link.aggregate_id))
    ))) throw refuse()
    const relatedReferences = targets.map(target => target.referenceCode).sort()
    if (!current) {
      // Use the locked provider evidence, not caller-supplied message text.
      // Preserve the Gmail import boundary and SuiteCRM's UTF-8 field limits.
      const nativeText = (value: string, bytes: number) => {
        const raw = Buffer.from(value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim(), 'utf8')
        let end = Math.min(raw.length, bytes)
        while (end < raw.length && (raw[end] & 0xc0) === 0x80) end--
        return raw.subarray(0,end).toString('utf8').trimEnd()
      }
      const subject = nativeText(evidence.subject, 255) || 'Inbound email'
      const description = nativeText((evidence.bodyText.split(/%xx/i, 1)[0] || evidence.snippet
        || 'Inbound email received.').slice(0,50_000), 100_000)
      const routing = { source: 'gmail-inbound', matchedBy: 'participant-email',
        referenceCode: primary.referenceCode, relatedReferences, canonicalSourceId: sourceId }
      const created = await stageCrmRecordWithClient(client, {
        entity: 'interactions', pipelineId, actorEmail, sourceKey: interaction.sourceKey, sourcePayload: routing,
        fields: {
          subject, description, contactId: people[0], contactIds: people, organizationId: orgs[0], organizationIds: orgs,
          interactionType: 'email', suiteCrmModule: 'Emails', agentEmail: actorEmail, agentName: actorEmail,
          occurredAt: evidence.receivedAt, direction: sent ? 'outbound' : 'inbound', deliveryStatus: sent ? 'sent' : 'received',
          providerMessageId: messageId, providerThreadId: threadId, metadata: { ...routing, inboundMessageId: inboundId },
        },
      }, { reviewedGmailRelationships: REVIEWED_GMAIL_RELATIONSHIPS })
      return { id: created.id, inserted: true }
    }
    const retainedPayload = current.source_payload as Record<string, unknown> | undefined
    const retainedMetadata = current.metadata as Record<string, unknown> | undefined
    if (current.pipeline_id !== pipelineId || current.canonical_source_id !== sourceId || current.source_key !== interaction.sourceKey
      || current.provider_message_id !== messageId || current.provider_thread_id !== threadId
      || current.interaction_type !== 'email' || current.suitecrm_module !== 'Emails'
      || current.organization_id !== orgs[0] || current.contact_id !== people[0]
      || current.lead_id || current.opportunity_id || current.meeting_id || current.campaign_id
      || retainedPayload?.source !== 'gmail-inbound' || retainedPayload.matchedBy !== 'participant-email'
      || ['true','1','yes'].includes(clean(retainedPayload.archived).toLowerCase())
      || retainedMetadata?.canonicalSourceId !== sourceId || retainedMetadata.inboundMessageId !== inboundId
      || retainedMetadata.reviewedGmailRecovery !== undefined
      || current.organization_ids[0] !== orgs[0] || current.contact_ids[0] !== people[0]
      || current.organization_ids.some(id => !orgs.includes(id)) || current.contact_ids.some(id => !people.includes(id))) throw refuse()
    if (current.organization_ids.length === orgs.length && current.contact_ids.length === people.length) {
      return { id: current.id, inserted: false }
    }
    // Do not overwrite a prior native copy from before shared CAS support, or
    // change a pending/unproven projection while its native result is unknown.
    const receipt = retainedMetadata.suiteCrmEmailProjection as Record<string, unknown> | undefined
    if (current.sync_status !== 'synced' || receipt?.version !== 2 || (!receipt.sharedPublication && !receipt.sharedRepair)
      || receipt.suiteCrmId !== current.suitecrm_id || receipt.globalId !== current.reference_code
      || typeof receipt.snapshotFingerprint !== 'string' || !/^[a-f0-9]{64}(?![\s\S])/u.test(receipt.snapshotFingerprint)
      || !Array.isArray(receipt.accounts) || !Array.isArray(receipt.contacts)
      || [...receipt.accounts].sort().join() !== accounts.rows.filter(row => current.organization_ids.includes(row.id)).map(row => row.suitecrm_id).sort().join()
      || [...receipt.contacts].sort().join() !== contacts.rows.filter(row => current.contact_ids.includes(row.id)).map(row => row.suitecrm_id).sort().join()) throw refuse()
    const staged = await stageCrmRecordWithClient(client, {
      entity: 'interactions', pipelineId, localId: current.id, sourceKey: interaction.sourceKey, actorEmail,
      sourcePayload: retainedPayload, fields: { organizationId: orgs[0], organizationIds: orgs,
        contactId: people[0], contactIds: people, interactionType: 'email', suiteCrmModule: 'Emails',
        subject: String(current.subject ?? ''), description: String(current.description ?? ''),
        metadata: { ...retainedMetadata, relatedReferences },
      },
    }, { preserveInteractionAgent: true, reviewedGmailRelationships: REVIEWED_GMAIL_RELATIONSHIPS })
    return { id: staged.id, inserted: false }
  })
}

/** Add positively identified participants to one existing email, without
 * re-importing its content or changing any established customer relationship.
 * Preview and apply share the same locked validation; only apply may stage. */
export async function enrichCrmEmailInteractionParticipantsInPostgres(input: {
  pipelineId: string
  interactionId: string
  ownerEmail: string
  providerMessageId: string
  providerThreadId: string | null
  mailboxId?: string
  targets: Array<{
    id: string
    entity: 'contacts' | 'leads'
    referenceCode: string
    organizationId: string | null
    email: string
  }>
  apply?: boolean
}): Promise<{ enriched: boolean }> {
  return withTransaction(async (client) => {
    if (input.apply === true) await lockCrmNativeEmailAuthorityWithClient(client)
    const unavailable = () => new Error('Existing Gmail interaction has conflicting CRM participant evidence')
    // Lock ownership/membership as well as the email. A formerly owned or
    // archived record is not permission to resurrect an activity on replay.
    const selected = await client.query<Record<string, unknown>>(
      `SELECT interaction.*, interaction.occurred_at::text AS retained_occurred_at FROM crm_interactions interaction
       JOIN pipeline_spaces pipeline ON pipeline.id = interaction.pipeline_id
       JOIN app_user_organization_memberships membership
         ON membership.organization_id = pipeline.workspace_organization_id
         AND membership.user_email = pipeline.owner_email AND membership.status = 'active'
       JOIN app_users owner_user ON owner_user.email = pipeline.owner_email AND owner_user.status = 'active'
       WHERE interaction.id = $1::uuid AND interaction.pipeline_id = $2::uuid
         AND pipeline.owner_email = $3 AND pipeline.reference_access_disabled = false
       FOR UPDATE OF interaction FOR SHARE OF pipeline, membership, owner_user`,
      [input.interactionId, input.pipelineId, input.ownerEmail],
    )
    const current = selected.rows[0]
    const sourcePayload = current?.source_payload as Record<string, unknown> | undefined
    if (!current || current.interaction_type !== 'email'
      || current.provider_message_id !== input.providerMessageId
      || (current.provider_thread_id != null && current.provider_thread_id !== input.providerThreadId)
      || ['true', '1', 'yes'].includes(String(sourcePayload?.archived ?? '').toLowerCase())
      || !input.targets.length) throw unavailable()
    if (!current.canonical_source_id || !input.mailboxId) throw unavailable()
    const canonical = await client.query<{ evidence: GmailMessageEvidence }>(`SELECT evidence FROM crm_email_sources
      WHERE id=$1::uuid AND mailbox_id=$2::uuid AND owner_email=$3 AND provider_message_id=$4
        AND provider_thread_id IS NOT DISTINCT FROM $5::text FOR SHARE`,
    [current.canonical_source_id, input.mailboxId, input.ownerEmail, input.providerMessageId, input.providerThreadId])
    if (canonical.rows.length !== 1) throw unavailable()
    const actualHeaders = canonical.rows[0].evidence.emailAddressHeaders
    const actualParticipants = new Set(['from','to','cc','bcc'].flatMap(kind =>
      (actualHeaders[kind as 'from' | 'to' | 'cc' | 'bcc'] || []).map(mailbox => mailbox.address.toLowerCase())))
    if (input.targets.some(target => !actualParticipants.has(target.email.trim().toLowerCase()))) throw unavailable()
    const mapping = await client.query<{ contact_id: string; is_primary: boolean; sort_order: number }>(
      `SELECT contact_id::text, is_primary, sort_order FROM crm_interaction_contacts
       WHERE pipeline_id = $1::uuid AND interaction_id = $2::uuid
       ORDER BY sort_order, contact_id FOR UPDATE`,
      [input.pipelineId, input.interactionId],
    )
    const existingContacts = Array.from(new Set([
      ...(current.contact_id ? [String(current.contact_id)] : []),
      ...mapping.rows.map((row) => row.contact_id),
    ]))
    const targetContacts = input.targets.filter((target) => target.entity === 'contacts')
    const contactIds = Array.from(new Set([...existingContacts, ...targetContacts.map((target) => target.id)]))
    const targetLeads = input.targets.filter((target) => target.entity === 'leads')
    const leadIds = Array.from(new Set([
      ...(current.lead_id ? [String(current.lead_id)] : []), ...targetLeads.map((target) => target.id),
    ]))
    type Participant = { id: string; organization_id: string | null; reference_code: string; email: string; active: boolean }
    const contacts = await client.query<Participant>(
      `SELECT id::text, organization_id::text, reference_code, lower(btrim(email)) AS email, ${activeCrmRecordSql('contact')} AS active
       FROM crm_contacts contact WHERE pipeline_id = $1::uuid AND id = ANY($2::uuid[]) FOR SHARE`,
      [input.pipelineId, contactIds],
    )
    const leads = await client.query<Participant>(
      `SELECT id::text, organization_id::text, reference_code, lower(btrim(email)) AS email, ${activeCrmRecordSql('lead')} AS active
       FROM crm_leads lead WHERE pipeline_id = $1::uuid AND id = ANY($2::uuid[]) FOR SHARE`,
      [input.pipelineId, leadIds],
    )
    if (contacts.rows.length !== contactIds.length || leads.rows.length !== leadIds.length
      || [...contacts.rows, ...leads.rows].some((row) => !row.active)) throw unavailable()
    // Recheck the exact reviewed target identity/account under the same locks
    // used for staging, not just the earlier participant-query snapshot.
    for (const target of input.targets) {
      const row = (target.entity === 'contacts' ? contacts : leads).rows.find((row) => row.id === target.id)
      if (!row || row.reference_code !== target.referenceCode
        || row.organization_id !== target.organizationId
        || row.email !== target.email.trim().toLowerCase()) throw unavailable()
    }
    const accountKeys = new Set(input.targets.map((target) => target.organizationId || target.id))
    if (accountKeys.size !== 1) throw unavailable()
    const organizationId = input.targets[0].organizationId
    if (current.organization_id && current.organization_id !== organizationId) throw unavailable()
    if ([...contacts.rows, ...leads.rows].some((row) => (
      organizationId ? row.organization_id !== organizationId : !input.targets.some((target) => target.id === row.id)
    ))) throw unavailable()
    // Other established parent relationships are retained, and may not smuggle
    // an unrelated customer into an otherwise matching contact selection.
    for (const [table, parentId] of [
      ['crm_opportunities', current.opportunity_id], ['crm_meetings', current.meeting_id],
    ] as const) {
      if (!parentId) continue
      const parents = await client.query<{ organization_id: string | null }>(
        `SELECT organization_id::text FROM ${table} WHERE pipeline_id = $1::uuid AND id = $2::uuid FOR SHARE`,
        [input.pipelineId, parentId],
      )
      if (parents.rows.length !== 1 || parents.rows[0].organization_id !== organizationId) throw unavailable()
    }
    if (organizationId) {
      const organization = await client.query<{ id: string }>(
        `SELECT id::text FROM crm_organizations organization
         WHERE pipeline_id = $1::uuid AND id = $2::uuid AND ${activeCrmRecordSql('organization')} FOR SHARE`,
        [input.pipelineId, organizationId],
      )
      if (organization.rows.length !== 1) throw unavailable()
    }
    const leadId = current.lead_id ? String(current.lead_id) : targetLeads.length === 1 ? targetLeads[0].id : null
    const unchanged = (current.organization_id || null) === organizationId
      && (current.contact_id || null) === (contactIds[0] || null)
      && (current.lead_id || null) === leadId
      && mapping.rows.length === contactIds.length
      && mapping.rows.every((row, index) => row.contact_id === contactIds[index] && row.is_primary === (index === 0))
    if (!input.apply || unchanged) return { enriched: false }
    // Copy the locked persisted snapshot, including source identity and authored
    // content. Normal staging updates native relationships and durable projection.
    await stageCrmRecordWithClient(client, {
      entity: 'interactions', pipelineId: input.pipelineId, localId: String(current.id),
      sourceKey: String(current.source_key), sourceSheetId: nullable(current.source_sheet_id),
      sourceRowNumber: current.source_row_number == null ? null : Number(current.source_row_number),
      sourcePayload: sourcePayload || {}, actorEmail: input.ownerEmail,
      fields: {
        organizationId, organizationIds: organizationId ? [organizationId] : [], contactId: contactIds[0] || null, contactIds, leadId,
        opportunityId: nullable(current.opportunity_id), meetingId: nullable(current.meeting_id),
        campaignId: nullable(current.campaign_id), interactionType: String(current.interaction_type),
        suiteCrmModule: current.suitecrm_module as SuiteCrmInteractionModule | null,
        activityStatus: current.activity_status as CrmActivityStatus | null,
        durationMinutes: current.duration_minutes == null ? null : Number(current.duration_minutes),
        subject: String(current.subject ?? ''), description: String(current.description ?? ''),
        agentEmail: nullable(current.agent_email), agentName: String(current.agent_name ?? ''),
        occurredAt: isoTimestamp(current.retained_occurred_at ?? current.occurred_at), direction: current.direction as CrmInteraction['direction'],
        deliveryStatus: String(current.delivery_status ?? ''),
        providerMessageId: String(current.provider_message_id), providerThreadId: nullable(current.provider_thread_id),
        metadata: current.metadata as Record<string, unknown> || {},
      },
    }, { preserveInteractionAgent: true, reviewedGmailRelationships: REVIEWED_GMAIL_RELATIONSHIPS })
    return { enriched: true }
  })
}

export type ReviewedGmailInteractionInput = {
  ownerEmail: string
  pipelineId: string
  connectionId: string
  providerMessageId: string
  providerThreadId: string | null
  participantEmails: string[]
  primaryOrganization: { id: string; referenceCode: string }
  contactTargets: Array<{ id: string; referenceCode: string; email: string; organizationId: string }>
  interaction: StageInteractionInput
  expectedExistingInteractionId?: string | null
  expectedTargetFingerprint?: string
  apply?: boolean
  mailboxIdentity: VerifiedGmailMailboxIdentity
  messageEvidence: GmailMessageEvidence
  legacyAdoption?: GmailReviewedHistoricalAdoption
  admissionScope?: CaseyGmailScope
  firstSeenLabelIds?: string[]
  decisionKind?: 'review' | 'correction' | 'late-contact'
  lateContactEmail?: string
  correctionReason?: string
}

type ReviewedEmailAudienceMode = 'legacy' | 'native' | 'shared'

/** Caller already owns the control singleton before any authority/source locks.
 * Never acquire control here: legacy publication holds row locks over provider
 * I/O and must keep using the separate legacy audience without this dispatch. */
async function reviewedEmailAudienceModeUnderControlWithClient(client: PoolClient, pipelineId?: string): Promise<ReviewedEmailAudienceMode> {
  const result = await client.query<{ enabled: boolean }>(
    'SELECT enabled FROM crm_native_email_publication_control WHERE singleton',
  )
  if (result.rows.length !== 1 || typeof result.rows[0].enabled !== 'boolean') {
    throw new Error('Native Email audience control mode is missing or inconsistent')
  }
  if (result.rows[0].enabled) return 'native'
  // Service configuration is consulted only for the one opted-in pipeline;
  // ordinary legacy or native-mode preview semantics do not change.
  if (pipelineId && typeof process !== 'undefined'
    && (process.env.CLAWPILOT_SUITECRM_SHARED_EMAIL_WORKSPACE_ID || process.env.CLAWPILOT_SUITECRM_SHARED_EMAIL_PIPELINE_ID)
    && sharedSuiteCrmEmailScope(pipelineId)) {
    const idle = await client.query(`SELECT 1 FROM crm_native_email_publication_control WHERE singleton AND NOT enabled
      AND active_operation_id IS NULL AND active_transition_id IS NULL AND active_initial_enrollment_id IS NULL`)
    if (idle.rows.length !== 1) throw new Error('Managed SuiteCRM Email authority is not idle')
    return 'shared'
  }
  return 'legacy'
}

/** Explicit mode is transaction-owned, never an API input or a fallback when
 * native identity/reader validation fails. Both branches retain their fences. */
async function reviewedEmailAudienceWithClient(client: PoolClient, pipelineId: string, mode: ReviewedEmailAudienceMode | undefined) {
  if (mode === 'native') return reviewedEmailAudienceUnderNativeControlWithClient(client, pipelineId)
  if (mode === 'legacy') return legacyReviewedEmailAudienceWithClient(client, pipelineId)
  if (mode === 'shared') return sharedSuiteCrmEmailScopeWithClient(client, pipelineId)
  throw new Error('An explicit held-control Email audience mode is required')
}

async function sharedSuiteCrmEmailScopeWithClient(client: PoolClient, pipelineId: string) {
  const scope = sharedSuiteCrmEmailScope(pipelineId)
  if (!scope) throw new Error('Shared SuiteCRM Email publication is not enabled for this pipeline')
  const binding = await client.query(`SELECT 1 FROM pipeline_spaces p JOIN workspace_organizations w ON w.id=p.workspace_organization_id
    WHERE p.id=$1::uuid AND w.id=$2::uuid AND NOT w.is_demo AND NOT p.reference_access_disabled FOR SHARE OF p,w`,
  [pipelineId,scope.workspaceId])
  if (binding.rows.length !== 1) throw new Error('Shared SuiteCRM Email workspace binding changed')
  return scope
}

/** Existing pipeline readers are the content audience. Companies and contacts
 * are discovery labels, never principals. Fail closed if a reader has no native
 * identity; native publication must independently prove the same reader set. */
async function legacyReviewedEmailAudienceWithClient(client: PoolClient, pipelineId: string) {
  const scope = await client.query<{ workspace_id: string; owner_native_id: string }>(`SELECT pipeline.workspace_organization_id::text AS workspace_id,
    owner_user.suitecrm_user_id AS owner_native_id FROM pipeline_spaces pipeline
    JOIN app_users owner_user ON owner_user.email=pipeline.owner_email AND owner_user.status='active'
    WHERE pipeline.id=$1::uuid AND NOT pipeline.reference_access_disabled FOR SHARE OF pipeline,owner_user`, [pipelineId])
  await client.query('SELECT user_email,access_role FROM pipeline_space_members WHERE pipeline_id=$1::uuid FOR SHARE', [pipelineId])
  const readers = await client.query<{ suitecrm_user_id: string | null }>(`SELECT app_user.suitecrm_user_id
    FROM pipeline_spaces pipeline JOIN app_users app_user ON app_user.status='active'
    JOIN app_user_organization_memberships workspace_member ON workspace_member.user_email=app_user.email
      AND workspace_member.organization_id=pipeline.workspace_organization_id AND workspace_member.status='active'
    LEFT JOIN pipeline_space_members member ON member.pipeline_id=pipeline.id AND member.user_email=app_user.email
    WHERE pipeline.id=$1::uuid AND (app_user.email=pipeline.owner_email OR member.user_email IS NOT NULL)
    ORDER BY app_user.email FOR SHARE OF app_user,workspace_member`, [pipelineId])
  if (scope.rows.length !== 1 || !scope.rows[0].owner_native_id || !readers.rows.length
    || readers.rows.some(row => !row.suitecrm_user_id)) throw new Error('Email audience needs verified native identities for all pipeline readers')
  const audience = { policy: 'pipeline-internal' as const, ownerSuiteCrmId: scope.rows[0].owner_native_id,
    allowedSuiteCrmUserIds: [...new Set(readers.rows.map(row => row.suitecrm_user_id!))].sort(),
    workspaceId: scope.rows[0].workspace_id, pipelineId, fingerprint: '' }
  audience.fingerprint = suiteCrmEmailAudienceFingerprint(audience)
  return audience
}

/** Native-only authority read. Caller MUST already hold the publication control
 * singleton FOR UPDATE in this transaction; its authority triggers fence changes.
 * Keep these reads lock-free to preserve control -> interaction -> outbox order.
 * Match the canonical organization viewCrm permission and explicit pipeline
 * membership/owner checks. Explicit inactive/denied members retain intent but
 * are not effective readers. Explicit NULL/zero-match app-only members remain
 * in the complete app scope but cannot become native readers. Missing or
 * ambiguous identity/membership data still holds. */
export async function reviewedEmailAudienceUnderNativeControlWithClient(client: PoolClient, pipelineId: string) {
  const refuse = () => new Error('Native Email audience requires unambiguous active CRM readers and native identities')
  const scope = await client.query<{ workspace_id: string; owner_email: string; owner_native_id: string; is_demo: boolean }>(
    `SELECT pipeline.workspace_organization_id::text AS workspace_id, pipeline.owner_email,
       owner_user.suitecrm_user_id AS owner_native_id, workspace.is_demo
     FROM pipeline_spaces pipeline
     JOIN workspace_organizations workspace ON workspace.id = pipeline.workspace_organization_id
     JOIN app_users owner_user ON owner_user.email = pipeline.owner_email
     WHERE pipeline.id = $1::uuid AND NOT pipeline.reference_access_disabled`, [pipelineId],
  )
  if (scope.rows.length !== 1 || !scope.rows[0].workspace_id || scope.rows[0].is_demo !== false) throw refuse()
  const readers = await client.query<{
    email: string; status: string; membership_status: string; suitecrm_user_id: string | null; membership_role: string; membership_permissions: unknown;
    membership_trashed_at: string | null; access_role: string | null; native_identity_count: number;
    workspace_id: string | null;
  }>(`SELECT intended.email, app_user.status, workspace_member.status AS membership_status, app_user.suitecrm_user_id,
       workspace_member.role AS membership_role, workspace_member.permissions AS membership_permissions,
       workspace_member.trashed_at::text AS membership_trashed_at, member.access_role, workspace_member.organization_id::text AS workspace_id,
       (SELECT count(*)::int FROM app_users identity_user
         WHERE identity_user.suitecrm_user_id = app_user.suitecrm_user_id) AS native_identity_count
     FROM pipeline_spaces pipeline
     JOIN LATERAL (SELECT pipeline.owner_email AS email UNION
       SELECT user_email FROM pipeline_space_members WHERE pipeline_id=pipeline.id) intended ON true
     LEFT JOIN app_users app_user ON app_user.email=intended.email
     LEFT JOIN app_user_organization_memberships workspace_member ON workspace_member.user_email = intended.email
       AND workspace_member.organization_id = pipeline.workspace_organization_id
     LEFT JOIN pipeline_space_members member ON member.pipeline_id = pipeline.id AND member.user_email = app_user.email
     WHERE pipeline.id = $1::uuid ORDER BY intended.email LIMIT 501`, [pipelineId])
  if (!readers.rows.length || readers.rows.length > 500) throw refuse()
  const emails = new Set<string>(), nativeIds = new Set<string>(), effectiveReaders: typeof readers.rows = []
  for (const reader of readers.rows) {
    let eligible: boolean
    try { eligible = nativeEmailPrincipalIsEligible(reader,false,true) } catch { throw refuse() }
    if (emails.has(reader.email) || (reader.suitecrm_user_id !== null && nativeIds.has(reader.suitecrm_user_id))
      || (reader.email !== scope.rows[0].owner_email && !['viewer', 'editor'].includes(reader.access_role || ''))) throw refuse()
    emails.add(reader.email)
    if (reader.suitecrm_user_id !== null) nativeIds.add(reader.suitecrm_user_id)
    if (eligible) effectiveReaders.push(reader)
  }
  const owner = effectiveReaders.find(reader => reader.email === scope.rows[0].owner_email)
  if (!owner || owner.suitecrm_user_id !== scope.rows[0].owner_native_id) throw refuse()
  const rootSources = await collectNativeEmailRootSourcesWithClient(client,[pipelineId])
  const rootReaders = projectNativeEmailRootReaders({sources:rootSources,pipelineId,workspaceId:scope.rows[0].workspace_id,stage:'before'})
  const combined = nativeEmailEffectivePipelinePrincipals({
    pipeline:{id:pipelineId,workspace_organization_id:scope.rows[0].workspace_id,owner_email:scope.rows[0].owner_email},
    members:readers.rows.filter(reader=>reader.email!==scope.rows[0].owner_email)
      .map(reader=>({user_email:reader.email,access_role:reader.access_role!})),
    principals:readers.rows,rootReaders,
  },false)
  const audience = { policy: 'pipeline-internal' as const, ownerSuiteCrmId: scope.rows[0].owner_native_id,
    allowedSuiteCrmUserIds: combined.map(row => String(row.suitecrm_user_id)).sort(), workspaceId: scope.rows[0].workspace_id, pipelineId, fingerprint: '' }
  audience.fingerprint = suiteCrmEmailAudienceFingerprint(audience)
  return audience
}

function reviewedGmailContentFingerprint(row: Record<string, unknown> | null): string {
  if (!row) return crmSourceHash(null)
  const metadata = { ...(row.metadata as Record<string, unknown> || {}) }
  delete metadata.reviewedGmailRecovery
  delete metadata.suiteCrmEmailProjection
  return crmSourceHash({
    identity: [row.id, row.pipeline_id, row.suitecrm_id, row.reference_code, row.source_key,
      row.source_sheet_id, row.source_row_number, row.source_hash],
    content: [row.subject, row.description, row.retained_occurred_at, row.interaction_type,
      row.suitecrm_module, row.activity_status, row.duration_minutes, row.direction, row.delivery_status],
    provider: [row.provider_message_id, row.provider_thread_id],
    assignment: [row.agent_email, row.agent_name],
    context: [row.organization_id, row.contact_id, row.lead_id, row.opportunity_id, row.meeting_id, row.campaign_id],
    source: row.source_payload, metadata, contacts: row.contact_ids, organizations: row.organization_ids,
  })
}

async function readReviewedGmailInteractionWithClient(client: PoolClient, pipelineId: string, messageId: string) {
  return client.query<Record<string, unknown>>(
    `SELECT interaction.*, interaction.occurred_at::text AS retained_occurred_at,
       ARRAY(SELECT related.contact_id::text FROM crm_interaction_contacts related
         WHERE related.pipeline_id = interaction.pipeline_id AND related.interaction_id = interaction.id
         ORDER BY related.sort_order, related.contact_id) AS contact_ids,
       ARRAY(SELECT related.organization_id::text FROM crm_interaction_organizations related
         WHERE related.pipeline_id = interaction.pipeline_id AND related.interaction_id = interaction.id
         ORDER BY related.sort_order, related.organization_id) AS organization_ids
     FROM crm_interactions interaction WHERE interaction.pipeline_id = $1::uuid
       AND interaction.provider_message_id = $2 ORDER BY interaction.id LIMIT 2 FOR UPDATE`,
    [pipelineId, messageId],
  )
}

async function prepareReviewedGmailInteractionWithClient(client: PoolClient, input: ReviewedGmailInteractionInput,
  emailAudienceMode: ReviewedEmailAudienceMode) {
  const refuse = () => new Error('Reviewed Gmail recovery evidence changed or conflicts with existing CRM relationships')
  const firstSeen = input.admissionScope === CASEY_FIRST_SEEN_SCOPE
  if (!input.contactTargets.length || input.contactTargets.length > 25
    || input.interaction.entity !== 'interactions' || input.interaction.pipelineId !== input.pipelineId
    || input.interaction.actorEmail !== input.ownerEmail || input.interaction.fields.interactionType !== 'email'
    || input.interaction.fields.providerMessageId !== input.providerMessageId
    || (input.interaction.fields.providerThreadId || null) !== input.providerThreadId) throw refuse()
  for (const email of [...new Set(input.participantEmails.map(value => value.trim().toLowerCase()))].sort()) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`crm-participant:${input.ownerEmail}:${email}`])
  }
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
    [`crm-reviewed-gmail:${input.pipelineId}:${input.providerMessageId}`])
  const scope = await client.query<Record<string, unknown>>(
    `SELECT pipeline.id::text, pipeline.workspace_organization_id::text, pipeline.owner_email,
       connection.connection_id, connection.account_email
     FROM pipeline_spaces pipeline
     JOIN app_users owner_user ON owner_user.email = pipeline.owner_email AND owner_user.status = 'active'
     JOIN app_user_organization_memberships membership
       ON membership.organization_id = pipeline.workspace_organization_id
       AND membership.user_email = pipeline.owner_email AND membership.status = 'active'
     JOIN user_maton_connections connection ON connection.owner_email = pipeline.owner_email
       AND connection.app = 'google-mail' AND connection.source = 'maton'
       AND connection.status = 'ACTIVE' AND connection.is_selected AND connection.connection_id = $3
     WHERE pipeline.id = $1::uuid AND pipeline.owner_email = $2 AND NOT pipeline.reference_access_disabled
     FOR SHARE OF pipeline, owner_user, membership, connection`,
    [input.pipelineId, input.ownerEmail, input.connectionId],
  )
  if (scope.rows.length !== 1) throw refuse()
  if (firstSeen) {
    // Mode is bound to this pipeline under the publication control lock.
    // The exact BPO stock path is also protected; ordinary legacy mode is not.
    if ((emailAudienceMode !== 'native' && emailAudienceMode !== 'shared') || !input.firstSeenLabelIds) throw refuse()
    assertCaseyFirstSeenMailbox(input.mailboxIdentity)
    assertCaseyFirstSeenEvidence({ evidence: input.messageEvidence, labelIds: input.firstSeenLabelIds })
    if (input.messageEvidence.messageId !== input.providerMessageId || input.messageEvidence.threadId !== input.providerThreadId) throw refuse()
  }
  const cache = await client.query<Record<string, unknown>>(
    `SELECT message.* FROM crm_inbound_messages message
     JOIN pipeline_spaces source_pipeline ON source_pipeline.id = message.pipeline_id
       AND source_pipeline.owner_email = message.owner_email
     WHERE message.owner_email = $1 AND message.external_message_id = $2
       AND message.external_thread_id IS NOT DISTINCT FROM $3::text
       AND message.raw_metadata->>'provider' = 'gmail'
     FOR UPDATE OF message FOR SHARE OF source_pipeline`,
    [input.ownerEmail, input.providerMessageId, input.providerThreadId],
  )
  if (!firstSeen && cache.rows.length !== 1) throw refuse()
  const cached = cache.rows[0] || { pipeline_id: input.pipelineId,
    raw_metadata: { emailAddressHeaders: input.messageEvidence.emailAddressHeaders, labelIds: input.firstSeenLabelIds } }
  const missingIntake = firstSeen && cache.rows.length === 0
  if (!input.mailboxIdentity || !input.messageEvidence) throw refuse()
  await lockGmailMailboxBindingWithClient(client, { ownerEmail: input.ownerEmail, connectionId: input.connectionId,
    identity: input.mailboxIdentity, observedAt: new Date().toISOString() })
  if (!missingIntake) assertSameRetainedGmailEvidence(retainedGmailMessageEvidence(cached), input.messageEvidence)
  // The batch already holds the ordinary per-owner intake lock. Use the same
  // per-mailbox source fence as ensureGmailSourceWithClient before checking for
  // normalized aliases or misplaced records that the exact cache query misses.
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',
    [`crm-email-source:${input.mailboxIdentity.mailboxId}:${input.providerMessageId}`])
  const inbound = await client.query(`SELECT id::text FROM crm_inbound_messages
    WHERE owner_email=$1 AND lower(btrim(external_message_id))=lower($2::text) ORDER BY id LIMIT 2 FOR UPDATE`, [input.ownerEmail, input.providerMessageId])
  if (missingIntake ? inbound.rows.length !== 0 : inbound.rows.length !== 1 || inbound.rows[0].id !== cached.id) throw refuse()
  const sources = await client.query(`SELECT id::text,mailbox_id::text,owner_email,intake_pipeline_id::text,provider_message_id,
      intake_workspace_id::text,observed_connection_id,provider_thread_id,evidence_hash
    FROM crm_email_sources WHERE lower(btrim(provider_message_id))=lower($1::text) AND (owner_email=$2 OR mailbox_id=$3::uuid)
    ORDER BY id LIMIT 2 FOR UPDATE`, [input.providerMessageId, input.ownerEmail, input.mailboxIdentity.mailboxId])
  if (cached.mailbox_id) {
    const source = sources.rows[0]
    if (cached.mailbox_id !== input.mailboxIdentity.mailboxId || !cached.canonical_source_id || sources.rows.length !== 1
      || source.id !== cached.canonical_source_id || source.mailbox_id !== input.mailboxIdentity.mailboxId
      || source.owner_email !== input.ownerEmail || source.provider_message_id !== input.providerMessageId
      || source.provider_thread_id !== input.providerThreadId || source.evidence_hash !== gmailEvidenceHash(input.messageEvidence)) throw refuse()
    // Historical intake may have occurred in another pipeline. The stricter
    // target-intake pins apply only to a replay of first-seen admission.
    if (firstSeen && (source.intake_pipeline_id !== input.pipelineId
      || source.intake_workspace_id !== scope.rows[0].workspace_organization_id || source.observed_connection_id !== input.connectionId
      || cached.pipeline_id !== input.pipelineId
      || (cached.raw_metadata as Record<string, unknown>)?.reviewedIntakeScope !== CASEY_FIRST_SEEN_SCOPE)) throw refuse()
  } else if (sources.rows.length || cached.canonical_source_id || (!missingIntake && (firstSeen || !input.legacyAdoption))) throw refuse()
  const other = await client.query(`SELECT interaction.id FROM crm_interactions interaction
    JOIN pipeline_spaces pipeline ON pipeline.id=interaction.pipeline_id
    WHERE pipeline.owner_email=$1 AND (lower(btrim(interaction.provider_message_id))=lower($3::text) OR interaction.canonical_source_id=$4::uuid)
      AND (interaction.pipeline_id<>$2::uuid OR interaction.provider_message_id IS DISTINCT FROM $3)
    ORDER BY interaction.id LIMIT 1 FOR UPDATE OF interaction`,
  [input.ownerEmail, input.pipelineId, input.providerMessageId, cached.canonical_source_id || null])
  if (other.rows.length) throw refuse()
  const raw = cached.raw_metadata as Record<string, unknown> || {}
  const headers = raw.emailAddressHeaders as Record<string, Array<{ address?: string }>> || {}
  if (!Array.isArray(headers.from) || headers.from.length !== 1
    || (raw.labelIds as string[] || []).some((label) => ['DRAFT', 'SPAM', 'TRASH'].includes(label))) throw refuse()
  const headerEmails = new Set(['from', 'to', 'cc', 'bcc'].flatMap((kind) => (
    Array.isArray(headers[kind]) ? headers[kind].map((mailbox) => clean(mailbox.address).toLowerCase()) : []
  )))
  const participantEmails = new Set(input.participantEmails.map((email) => clean(email).toLowerCase()))
  const contactIds = uniqueUuidList(input.contactTargets.map((target) => target.id))
  if (contactIds.length !== input.contactTargets.length) throw refuse()
  if (input.decisionKind === 'late-contact') {
    // Recheck the same admission under the owner/source/participant locks,
    // including membership in the original intake workspace. A previously
    // displayed candidate is not authority to attach it to another pipeline.
    const address = clean(input.lateContactEmail).toLowerCase()
    if (input.legacyAdoption || input.admissionScope || !address
      || !input.contactTargets.some(target => target.email === address)) throw refuse()
    const admitted = await client.query<{ id: string; ids: string[] }>(lateContactGmailAdmissionSql(true), [
      input.ownerEmail, input.pipelineId, scope.rows[0].workspace_organization_id, input.mailboxIdentity.mailboxId,
      address, [input.providerMessageId], input.connectionId, ordinaryGmailArchiveAddress(),
    ])
    if (admitted.rows.length !== 1 || admitted.rows[0].id !== cached.id
      || contactIds.some(id => !admitted.rows[0].ids.includes(id))) throw refuse()
  }
  const contacts = await client.query<{ id: string; reference_code: string; email: string; organization_id: string | null; active: boolean }>(
    `SELECT id::text, reference_code, lower(btrim(email)) AS email, organization_id::text,
       ${activeCrmRecordSql('contact')} AS active
     FROM crm_contacts contact WHERE pipeline_id = $1::uuid AND id = ANY($2::uuid[]) FOR SHARE`,
    [input.pipelineId, contactIds],
  )
  if (contacts.rows.length !== contactIds.length) throw refuse()
  const eligible = await client.query<{ id: string }>(
    `SELECT pipeline.id::text FROM pipeline_spaces pipeline
     JOIN app_user_organization_memberships membership ON membership.organization_id = pipeline.workspace_organization_id
       AND membership.user_email = pipeline.owner_email AND membership.status = 'active'
     WHERE pipeline.owner_email = $1 AND NOT pipeline.reference_access_disabled
     ORDER BY pipeline.id FOR SHARE OF pipeline, membership`, [input.ownerEmail])
  const candidates = await client.query<{ id: string; pipeline_id: string; entity: string; reference_code: string; email: string }>(
    crmParticipantEmailCandidatesSql(), [eligible.rows.map((row) => row.id), input.contactTargets.map((target) => clean(target.email).toLowerCase())])
  if (candidates.rows.length !== contactIds.length || candidates.rows.some((row) => row.pipeline_id !== input.pipelineId
    || row.entity !== 'contacts' || !contactIds.includes(row.id))) throw refuse()
  for (const target of input.contactTargets) {
    const row = contacts.rows.find((row) => row.id === target.id)
    const email = clean(target.email).toLowerCase()
    if (!row?.active || row.reference_code !== target.referenceCode || row.email !== email
      || row.organization_id !== target.organizationId || !headerEmails.has(email) || !participantEmails.has(email)) throw refuse()
  }
  const organizationIds = [input.primaryOrganization.id, ...Array.from(new Set(input.contactTargets.map((target) => target.organizationId)))
    .filter((id) => id !== input.primaryOrganization.id).sort()]
  if (!input.contactTargets.some((target) => target.organizationId === input.primaryOrganization.id)) throw refuse()
  const organizations = await client.query<{ id: string; reference_code: string; active: boolean }>(
    `SELECT id::text, reference_code, ${activeCrmRecordSql('organization')} AS active
     FROM crm_organizations organization WHERE pipeline_id = $1::uuid AND id = ANY($2::uuid[]) ORDER BY id FOR SHARE`,
    [input.pipelineId, organizationIds],
  )
  if (organizations.rows.length !== organizationIds.length || organizations.rows.some((row) => !row.active)
    || !organizations.rows.some((row) => row.id === input.primaryOrganization.id && row.reference_code === input.primaryOrganization.referenceCode)) throw refuse()
  if (firstSeen) assertCaseyFirstSeenPlacement({ primaryOrganization: input.primaryOrganization,
    organizations: organizations.rows.map(row => ({ id: row.id, referenceCode: row.reference_code })),
    contacts: input.contactTargets })
  if (input.legacyAdoption) {
    const adoption = input.legacyAdoption.kind === 'reviewed-casey-two-adoption-v1' ? prepareCaseyGmailAdoption({ scope: {
      ownerEmail: input.ownerEmail, connectionId: input.connectionId, inboundMessageId: String(cached.id), intakePipelineId: String(cached.pipeline_id),
      pipelineId: input.pipelineId, messageIds: ['1a18e03ea586cd7e','1a18f01749eb87a6'],
      threadId: input.providerThreadId || '', primaryOrganization: input.primaryOrganization,
      organizations: organizations.rows.map(row => ({ id: row.id, referenceCode: row.reference_code })),
    }, identity: input.mailboxIdentity, adoptedAt: new Date().toISOString(),
    cached: retainedGmailMessageEvidence(cached), current: input.messageEvidence }) : prepareBoundedLegacyGmailAdoption({ scope: {
      pipelineId: input.pipelineId, messageIds: ['1a17e730c78d319c','1a17f5004f29592c','1a17f5d46a224e0a'],
      threadId: input.providerThreadId || '', primaryOrganization: input.primaryOrganization,
      organizations: organizations.rows.map(row => ({ id: row.id, referenceCode: row.reference_code })),
    }, identity: input.mailboxIdentity, adoptedAt: new Date().toISOString(),
    cached: retainedGmailMessageEvidence(cached), current: input.messageEvidence })
    if (crmSourceHash(adoption) !== crmSourceHash(input.legacyAdoption)) throw refuse()
    if (adoption.kind === 'reviewed-casey-two-adoption-v1') {
      if (input.admissionScope !== 'casey-reviewed-two-v1' || (input.decisionKind || 'review') !== 'review'
        || input.correctionReason !== undefined || (cached.mailbox_id && !raw.legacyAdoption)) throw refuse()
      if (raw.legacyAdoption) {
        const previous = raw.legacyAdoption as typeof adoption
        assertCaseyGmailAdoption(previous)
        const oldPins: Partial<typeof previous> = { ...previous }; delete oldPins.accountEmail; delete oldPins.identityVerifiedAt
        const newPins: Partial<typeof adoption> = { ...adoption }; delete newPins.accountEmail; delete newPins.identityVerifiedAt
        // jsonb does not preserve object insertion order. Compare the same
        // strict proof fields canonically; their values are scalars/string lists.
        if (crmSourceHash(Object.keys(oldPins).sort().map(key => [key, oldPins[key as keyof typeof oldPins]]))
          !== crmSourceHash(Object.keys(newPins).sort().map(key => [key, newPins[key as keyof typeof newPins]]))) throw refuse()
      }
    }
  }
  const selected = await readReviewedGmailInteractionWithClient(client, input.pipelineId, input.providerMessageId)
  if (selected.rows.length > 1) throw refuse()
  const current = selected.rows[0] || null
  if (firstSeen && (missingIntake === Boolean(current)
    || (!missingIntake && (cached.interaction_id !== current?.id || current?.canonical_source_id !== cached.canonical_source_id)))) throw refuse()
  if (current && ((!current.canonical_source_id && !input.legacyAdoption)
    || (current.canonical_source_id && current.canonical_source_id !== cached.canonical_source_id))) throw refuse()
  if (current && (current.interaction_type !== 'email' || current.suitecrm_module !== 'Emails'
    || ['true', '1', 'yes'].includes(String((current.source_payload as Record<string, unknown>)?.archived ?? '').toLowerCase())
    || (current.provider_thread_id != null && current.provider_thread_id !== input.providerThreadId)
    || (input.decisionKind !== 'correction' && ((current.organization_id != null && current.organization_id !== input.primaryOrganization.id)
      || ((current.contact_ids as string[] || []).some((id) => !contactIds.includes(id)))
      || (current.contact_id && !contactIds.includes(String(current.contact_id)))
      || ((current.organization_ids as string[] || []).some((id) => !organizationIds.includes(id))))))) throw refuse()
  if (input.decisionKind === 'correction' && (!clean(input.correctionReason) || clean(input.correctionReason).length > 500)) throw refuse()
  for (const [table, id] of [['crm_leads', current?.lead_id], ['crm_opportunities', current?.opportunity_id], ['crm_meetings', current?.meeting_id]] as const) {
    if (!id) continue
    const related = await client.query<{ organization_id: string | null }>(
      `SELECT organization_id::text FROM ${table} WHERE pipeline_id = $1::uuid AND id = $2::uuid FOR SHARE`, [input.pipelineId, id])
    if (related.rows.length !== 1 || related.rows[0].organization_id !== input.primaryOrganization.id) throw refuse()
  }
  const links = await client.query<{ reference_code: string; interaction_id: string | null; pipeline_id: string | null }>(
    `SELECT link.reference_code, link.interaction_id::text, interaction.pipeline_id::text
     FROM crm_inbound_message_links link LEFT JOIN crm_interactions interaction ON interaction.id = link.interaction_id
     WHERE link.inbound_message_id = $1::uuid ORDER BY link.reference_code FOR UPDATE OF link`, [cached.id || null])
  const references = new Set([...input.contactTargets.map((target) => target.referenceCode), ...organizations.rows.map((row) => row.reference_code)])
  if (links.rows.some((link) => (input.decisionKind !== 'correction' && !references.has(link.reference_code)) || (link.interaction_id
    && (link.interaction_id !== current?.id || link.pipeline_id !== input.pipelineId)))
    || (cached.interaction_id && cached.interaction_id !== current?.id)
    || (input.decisionKind !== 'correction' && cached.organization_id && cached.organization_id !== input.primaryOrganization.id)
    || (input.decisionKind !== 'correction' && cached.contact_id && !contactIds.includes(String(cached.contact_id)))
    || (cached.lead_id && cached.lead_id !== current?.lead_id)) throw refuse()
  const orderedContactIds = Array.from(new Set([
    ...(input.decisionKind !== 'correction' && current?.contact_id ? [String(current.contact_id)] : []),
    ...(input.decisionKind !== 'correction' ? current?.contact_ids as string[] || [] : []),
    ...input.contactTargets.filter((target) => target.organizationId === input.primaryOrganization.id).map((target) => target.id),
    ...contactIds,
  ]))
  const metadata = current?.metadata as Record<string, unknown> || {}
  const receipt = metadata.reviewedGmailRecovery as { targetFingerprint?: string; contentFingerprint?: string; evidenceFingerprint?: string } | undefined
  const alreadyLinked = Boolean(current && (current.organization_ids as string[] || []).join() === organizationIds.join()
    && (current.contact_ids as string[] || []).join() === orderedContactIds.join()
    && current.organization_id === input.primaryOrganization.id)
  const stableCache = { ...cached }
  delete stableCache.interaction_id; delete stableCache.organization_id; delete stableCache.contact_id; delete stableCache.lead_id
  delete stableCache.mailbox_id; delete stableCache.canonical_source_id
  stableCache.raw_metadata = { ...raw }
  delete (stableCache.raw_metadata as Record<string, unknown>).legacyAdoption
  // The first-seen receipt must compare against the same canonical evidence
  // after our generated cache UUID and provenance timestamps exist.
  const fingerprintCache = firstSeen ? { admission: CASEY_FIRST_SEEN_SCOPE,
    labels: [...new Set(input.firstSeenLabelIds)].sort() } : stableCache
  const fingerprintInboundId = firstSeen ? null : cached.id
  const evidenceFingerprint = crmSourceHash({ scope: scope.rows[0], cache: fingerprintCache,
    ...(input.admissionScope ? { admissionScope: input.admissionScope } : {}),
    mailboxIdentity: input.mailboxIdentity, messageEvidence: input.messageEvidence, legacyAdoption: input.legacyAdoption,
    audience: await reviewedEmailAudienceWithClient(client, input.pipelineId, emailAudienceMode),
    primary: input.primaryOrganization, targets: [...input.contactTargets].sort((a, b) => a.id.localeCompare(b.id)), organizations: organizations.rows,
    generated: { ...input.interaction, fields: { ...input.interaction.fields,
      metadata: { ...input.interaction.fields.metadata, inboundMessageId: fingerprintInboundId } } } })
  const receiptValid = alreadyLinked && receipt?.contentFingerprint === reviewedGmailContentFingerprint(current)
    && receipt.evidenceFingerprint === evidenceFingerprint && typeof receipt.targetFingerprint === 'string'
  if (firstSeen && !missingIntake && !receiptValid) throw refuse()
  const targetFingerprint = receiptValid ? receipt!.targetFingerprint! : crmSourceHash({ version: 1, scope: scope.rows[0],
    ...(input.admissionScope ? { admissionScope: input.admissionScope } : {}),
    provider: [input.providerMessageId, input.providerThreadId], cache: fingerprintCache,
    mailboxIdentity: input.mailboxIdentity, messageEvidence: input.messageEvidence, legacyAdoption: input.legacyAdoption,
    audience: await reviewedEmailAudienceWithClient(client, input.pipelineId, emailAudienceMode),
    primary: input.primaryOrganization, targets: [...input.contactTargets].sort((a, b) => a.id.localeCompare(b.id)),
    current: reviewedGmailContentFingerprint(current), links: links.rows,
    generated: { ...input.interaction, fields: { ...input.interaction.fields,
      metadata: { ...input.interaction.fields.metadata, inboundMessageId: fingerprintInboundId } } } })
  if (input.apply && (input.expectedTargetFingerprint !== targetFingerprint
    || (input.expectedExistingInteractionId !== (current?.id || null)
      && !(input.expectedExistingInteractionId === null && receiptValid && receipt?.targetFingerprint === input.expectedTargetFingerprint)))) throw refuse()
  return { input, current, cached, missingIntake, organizationIds, contactIds: orderedContactIds, targetFingerprint, alreadyLinked, receiptValid, evidenceFingerprint }
}

async function applyReviewedGmailInteractionWithClient(client: PoolClient,
  plan: Awaited<ReturnType<typeof prepareReviewedGmailInteractionWithClient>>, emailAudienceMode: ReviewedEmailAudienceMode) {
  const { input, current, cached, organizationIds, contactIds, targetFingerprint } = plan
  if (!input.apply || plan.receiptValid) return { interactionId: current ? String(current.id) : null,
    inboundMessageId: cached.id ? String(cached.id) : null, applied: false, alreadyLinked: plan.alreadyLinked, targetFingerprint, linksAdded: 0 }
  const sourcePipeline = await client.query<{ workspace_id: string }>(`SELECT workspace_organization_id::text AS workspace_id
    FROM pipeline_spaces WHERE id=$1::uuid AND owner_email=$2 FOR SHARE`, [cached.pipeline_id, input.ownerEmail])
  if (sourcePipeline.rows.length !== 1) throw new Error('Gmail intake workspace changed')
  const source = await ensureGmailSourceWithClient(client, { ownerEmail: input.ownerEmail, connectionId: input.connectionId,
    identity: input.mailboxIdentity, observedAt: new Date().toISOString(), intakePipelineId: String(cached.pipeline_id),
    intakeWorkspaceId: sourcePipeline.rows[0].workspace_id, evidence: input.messageEvidence })
  let inboundMessageId = cached.id ? String(cached.id) : ''
  if (plan.missingIntake) {
    const evidence = input.messageEvidence
    const inserted = await client.query<{ id: string }>(`INSERT INTO crm_inbound_messages
      (owner_email,pipeline_id,external_message_id,external_thread_id,sender_email,recipient_emails,subject,received_at,
        snippet,body_text,marker_references,raw_metadata,mailbox_id,canonical_source_id)
      VALUES($1,$2::uuid,$3,$4,$5,$6,$7,$8::timestamptz,$9,$10,$11,$12::jsonb,$13::uuid,$14::uuid) RETURNING id::text`,
    [input.ownerEmail, input.pipelineId, evidence.messageId, evidence.threadId, evidence.senderEmail, evidence.recipientEmails,
      evidence.subject, evidence.receivedAt, evidence.snippet, evidence.bodyText, evidence.markerReferences,
      JSON.stringify({ provider: 'gmail', identityStatus: 'verified', reviewedIntakeScope: CASEY_FIRST_SEEN_SCOPE,
        emailAddressHeaders: evidence.emailAddressHeaders, labelIds: input.firstSeenLabelIds, intakeProvenance: source.provenance }),
      input.mailboxIdentity.mailboxId, source.sourceId])
    inboundMessageId = inserted.rows[0]?.id || ''
    if (!inboundMessageId) throw new Error('Reviewed Gmail intake was not created')
  } else if (!cached.mailbox_id && !cached.canonical_source_id) {
    // Enqueue reads Gmail headers through the canonical cache/source binding.
    // Adopt this locked retained cache before staging, inside the same batch
    // transaction, so its first outbox job includes the verified sender.
    const bound = await client.query(`UPDATE crm_inbound_messages
      SET mailbox_id=$5::uuid,canonical_source_id=$6::uuid
      WHERE id=$1::uuid AND owner_email=$2 AND external_message_id=$3
        AND external_thread_id IS NOT DISTINCT FROM $4::text
        AND mailbox_id IS NULL AND canonical_source_id IS NULL RETURNING id`,
    [inboundMessageId, input.ownerEmail, input.providerMessageId, input.providerThreadId,
      input.mailboxIdentity.mailboxId, source.sourceId])
    if (bound.rows.length !== 1) throw new Error('Reviewed Gmail cache binding changed before staging')
  }
  const metadata = { ...(current?.metadata as Record<string, unknown> || input.interaction.fields.metadata),
    canonicalSourceId: source.sourceId, inboundMessageId, reviewedGmailRecovery: { targetFingerprint } }
  const fields: StageInteractionInput['fields'] = current ? {
    organizationId: input.primaryOrganization.id, organizationIds, contactIds, contactId: contactIds[0] || null,
    leadId: nullable(current.lead_id), opportunityId: nullable(current.opportunity_id), meetingId: nullable(current.meeting_id),
    campaignId: nullable(current.campaign_id), interactionType: 'email', suiteCrmModule: current.suitecrm_module as SuiteCrmInteractionModule,
    activityStatus: current.activity_status as CrmActivityStatus | null, durationMinutes: current.duration_minutes == null ? null : Number(current.duration_minutes),
    subject: String(current.subject ?? ''), description: String(current.description ?? ''),
    agentEmail: nullable(current.agent_email), agentName: String(current.agent_name ?? ''),
    occurredAt: isoTimestamp(current.retained_occurred_at), direction: current.direction as CrmInteraction['direction'],
    deliveryStatus: String(current.delivery_status ?? ''), providerMessageId: String(current.provider_message_id),
    providerThreadId: nullable(current.provider_thread_id), metadata,
  } : { ...input.interaction.fields, organizationId: input.primaryOrganization.id, organizationIds, contactIds,
    contactId: contactIds[0] || null, metadata }
  const staged = await stageCrmRecordWithClient(client, {
    ...input.interaction, localId: current ? String(current.id) : null,
    sourceKey: current ? String(current.source_key) : gmailMessageSourceKey(input.mailboxIdentity, input.providerMessageId),
    sourceSheetId: current ? nullable(current.source_sheet_id) : input.interaction.sourceSheetId,
    sourceRowNumber: current ? current.source_row_number == null ? null : Number(current.source_row_number) : input.interaction.sourceRowNumber,
    sourcePayload: current ? current.source_payload as Record<string, unknown> : input.interaction.sourcePayload,
    fields,
  }, { preserveInteractionAgent: Boolean(current), reviewedGmailRelationships: REVIEWED_GMAIL_RELATIONSHIPS })
  const [saved] = (await readReviewedGmailInteractionWithClient(client, input.pipelineId, input.providerMessageId)).rows
  if (!saved || saved.id !== staged.id) throw new Error('Reviewed Gmail provider identity changed while staging')
  await client.query(`UPDATE crm_inbound_messages SET interaction_id=$2::uuid,organization_id=$3::uuid,
    contact_id=$4::uuid,mailbox_id=$5::uuid,canonical_source_id=$6::uuid,
    raw_metadata=CASE WHEN $7::jsonb IS NULL THEN raw_metadata ELSE raw_metadata || jsonb_build_object('legacyAdoption',$7::jsonb) END
    WHERE id=$1::uuid`, [inboundMessageId, staged.id, input.primaryOrganization.id, contactIds[0] || null,
    input.mailboxIdentity.mailboxId, source.sourceId, input.legacyAdoption ? JSON.stringify(input.legacyAdoption) : null])
  const related = [...input.contactTargets.map(target => ({ reference: target.referenceCode, contact: target.id, organization: target.organizationId })),
    ...plan.organizationIds.map(id => ({ reference: id === input.primaryOrganization.id ? input.primaryOrganization.referenceCode : '', contact: null, organization: id }))]
  const companyRefs = await client.query<{ id: string; reference_code: string }>(
    'SELECT id::text,reference_code FROM crm_organizations WHERE pipeline_id=$1::uuid AND id=ANY($2::uuid[])', [input.pipelineId, organizationIds])
  for (const link of related) if (!link.reference) link.reference = companyRefs.rows.find(row => row.id === link.organization)!.reference_code
  await client.query(`DELETE FROM crm_inbound_message_links WHERE inbound_message_id=$1::uuid AND NOT(reference_code=ANY($2::text[]))`,
    [inboundMessageId, related.map(link => link.reference)])
  for (const link of related) await client.query(`INSERT INTO crm_inbound_message_links
    (inbound_message_id,reference_code,interaction_id,aggregate_type,aggregate_id)
    VALUES($1::uuid,$2,$3::uuid,$4,$5)
    ON CONFLICT(inbound_message_id,reference_code) DO UPDATE SET interaction_id=EXCLUDED.interaction_id,
      aggregate_type=EXCLUDED.aggregate_type,aggregate_id=EXCLUDED.aggregate_id`,
  [inboundMessageId, link.reference, staged.id, link.contact ? 'crm_contacts' : 'crm_organizations', link.contact || link.organization])
  const previous = await client.query<{ id: string; revision: number }>(`SELECT id::text,revision FROM crm_email_review_decisions
    WHERE interaction_id=$1::uuid ORDER BY revision DESC LIMIT 1 FOR UPDATE`, [staged.id])
  const audience = await reviewedEmailAudienceWithClient(client, input.pipelineId, emailAudienceMode)
  await client.query(`INSERT INTO crm_email_review_decisions(pipeline_id,interaction_id,source_id,revision,decision_hash,
    kind,actor_email,associations,audience,provenance,previous_decision_id)
    VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::uuid)`,
  [input.pipelineId, staged.id, source.sourceId, (previous.rows[0]?.revision || 0) + 1, targetFingerprint,
    input.legacyAdoption ? 'legacy-adoption' : input.decisionKind || 'review', input.ownerEmail,
    JSON.stringify({ organizationIds, contactIds, primaryOrganizationId: input.primaryOrganization.id }), JSON.stringify(audience),
    JSON.stringify({ source: source.provenance, legacyAdoption: input.legacyAdoption || null, reason: input.correctionReason || null,
      ...(plan.missingIntake ? { admissionScope: CASEY_FIRST_SEEN_SCOPE } : {}) }), previous.rows[0]?.id || null])
  await recordAuditEvent({ actor: input.ownerEmail, eventType: 'crm.email_association.reviewed',
    aggregateType: 'crm_interactions', aggregateId: staged.id, eventKey: `crm-email-decision:${staged.id}:${targetFingerprint}`,
    payload: { pipelineId: input.pipelineId, sourceId: source.sourceId, decisionKind: input.decisionKind || 'review',
      previousDecisionId: previous.rows[0]?.id || null, primaryOrganizationId: input.primaryOrganization.id,
      organizationIds, contactIds, originalMailboxProvenance: input.legacyAdoption ? 'unknown' : 'verified',
      reason: input.correctionReason || null, providerWrites: 0 } }, client)
  await client.query(`UPDATE crm_interactions SET metadata = metadata || $2::jsonb WHERE id = $1::uuid`,
    [staged.id, JSON.stringify({ reviewedGmailRecovery: { targetFingerprint, contentFingerprint: reviewedGmailContentFingerprint(saved),
      evidenceFingerprint: plan.evidenceFingerprint } })])
  return { interactionId: staged.id, inboundMessageId, applied: true, alreadyLinked: true, targetFingerprint, linksAdded: related.length }
}

/** Explicit reviewed recovery only; generic CRM field/metadata values cannot
 * obtain the private multi-company staging capability. Every message in a batch
 * is validated before the first write; the distinct pinned Casey first-seen
 * scope is the only path that may create its own inbound/source rows. */
export async function stageReviewedGmailInteractionsInPostgres(input: {
  messages: ReviewedGmailInteractionInput[]
  apply?: boolean
}) {
  if (!input.messages.length || input.messages.length > 25
    || new Set(input.messages.map((message) => `${message.pipelineId}:${message.providerMessageId}`)).size !== input.messages.length) {
    throw new Error('A bounded unique reviewed Gmail recovery batch is required')
  }
  const casey = input.messages.some(message => message.admissionScope !== undefined || message.firstSeenLabelIds !== undefined
    || message.legacyAdoption?.kind === 'reviewed-casey-two-adoption-v1')
  const firstSeen = input.messages[0].admissionScope === CASEY_FIRST_SEEN_SCOPE
  const messageIds = input.messages.map(message => message.providerMessageId)
  if (casey && input.messages.some(message => !matchesCaseyPair({ ...message, messageIds })
    || (message.decisionKind || 'review') !== 'review' || message.correctionReason !== undefined
    || (firstSeen ? message.admissionScope !== CASEY_FIRST_SEEN_SCOPE || message.legacyAdoption !== undefined || !Array.isArray(message.firstSeenLabelIds)
      : message.admissionScope !== CASEY_RETAINED_SCOPE || message.legacyAdoption?.kind !== 'reviewed-casey-two-adoption-v1'
        || message.firstSeenLabelIds !== undefined))) throw new Error('Casey Gmail admission requires the exact separately reviewed two-message scope')
  if (!casey && input.messages.some(message => message.legacyAdoption)
    && input.messages.map(message => message.providerMessageId).sort().join(',') !== '1a17e730c78d319c,1a17f5004f29592c,1a17f5d46a224e0a') {
    throw new Error('Historical adoption is limited to the three selected messages')
  }
  return withTransaction(async (client) => {
    // Preview also locks its authority snapshot, without changing any rows.
    // This must precede participant/source locks: enabled audience derivation
    // reads root and membership authority under the caller-owned control fence.
    await lockCrmNativeEmailAuthorityWithClient(client)
    const pipelineIds = [...new Set(input.messages.map(message => message.pipelineId))].sort()
    const emailAudienceModes = new Map<string, ReviewedEmailAudienceMode>()
    for (const pipelineId of pipelineIds) emailAudienceModes.set(pipelineId, await reviewedEmailAudienceModeUnderControlWithClient(client, pipelineId))
    // Deterministic per-owner/email fences are also acquired by the DB contact
    // and lead triggers, including imports. Unrelated identities remain writable.
    const identityKeys = [...new Set(input.messages.flatMap(message => message.participantEmails.map(email =>
      `crm-participant:${message.ownerEmail}:${email.trim().toLowerCase()}`)))].sort()
    for (const key of identityKeys) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key])
    const intakeKeys = [...new Set(input.messages.map(message => `crm-email-intake:${message.ownerEmail}:${message.providerMessageId}`))].sort()
    for (const key of intakeKeys) await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key])
    const plans = new Map<ReviewedGmailInteractionInput, Awaited<ReturnType<typeof prepareReviewedGmailInteractionWithClient>>>()
    for (const message of [...input.messages].sort((a, b) => `${a.pipelineId}:${a.providerMessageId}`.localeCompare(`${b.pipelineId}:${b.providerMessageId}`))) {
      plans.set(message, await prepareReviewedGmailInteractionWithClient(client, { ...message, apply: input.apply === true }, emailAudienceModes.get(message.pipelineId)!))
    }
    if (firstSeen && new Set([...plans.values()].map(plan => plan.missingIntake)).size !== 1) {
      throw new Error('The Casey pair cannot mix newly observed and already imported messages')
    }
    const results = []
    for (const message of input.messages) results.push(await applyReviewedGmailInteractionWithClient(client, plans.get(message)!, emailAudienceModes.get(message.pipelineId)!))
    return results
  })
}

export async function stageReviewedGmailInteractionInPostgres(input: ReviewedGmailInteractionInput) {
  const [result] = await stageReviewedGmailInteractionsInPostgres({ messages: [input], apply: input.apply })
  return result
}

async function lockCrmMutation(client: PoolClient, key: string) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key])
}

export async function archiveCrmRecordInPostgres(input: {
  pipelineId: string
  entity: 'organizations' | 'contacts' | 'leads' | 'interactions' | 'campaigns'
  id: string
  actorEmail: string
  emitSuiteCrmOutbox?: boolean
  archiveSource?: 'clawpilot' | 'suitecrm'
  expectedSuiteCrmIdentity?: { nativeId: string; globalId: string }
}) {
  return withTransaction(async (client) => {
    await lockCrmNativeEmailAuthorityWithClient(client)
    await client.query("SELECT set_config('clawpilot.crm_shared_write_v1', 'on', true)")
    const table = ENTITY_TABLE[input.entity]
    const identityEntity = input.entity === 'organizations' || input.entity === 'contacts'
    if (identityEntity) await lockCrmMutation(client, `crm-record-lifecycle:${input.pipelineId}`)
    await lockCrmMutation(client, `crm-archive:${input.pipelineId}:${input.entity}:${input.id}`)
    const selected = await client.query<{
      id: string
      reference_code: string
      suitecrm_id: string | null
      suitecrm_module: SuiteCrmInteractionModule | null
      source_payload: Record<string, unknown> | null
      managed_identity: boolean
    }>(
      `SELECT id::text, reference_code, suitecrm_id,
         ${input.entity === 'interactions' ? 'suitecrm_module' : 'NULL::text AS suitecrm_module'},
         source_payload,
         ${input.entity === 'organizations'
    ? "(workspace_organization_id IS NOT NULL OR relationship_type IN ('workspace_root','workspace_member'))"
    : input.entity === 'contacts' ? "(app_user_email IS NOT NULL OR pipeline_user = true OR contact_type = 'pipeline_user')" : 'false'} AS managed_identity
       FROM ${table}
       WHERE pipeline_id = $1::uuid AND id = $2::uuid
       FOR UPDATE`,
      [input.pipelineId, input.id],
    )
    const record = selected.rows[0]
    if (!record) throw new Error('CRM record not found')
    if (record.managed_identity) throw new Error('Workspace and login identities must be managed in Settings, not deleted from CRM')
    if (identityEntity && input.archiveSource === 'suitecrm' && !input.expectedSuiteCrmIdentity) {
      throw new Error('Confirmed native deletion identity is required')
    }
    if (input.expectedSuiteCrmIdentity) {
      const expected = input.expectedSuiteCrmIdentity
      if (record.suitecrm_id !== expected.nativeId || record.reference_code !== expected.globalId) {
        throw new Error('CRM deletion binding changed')
      }
    }
    if (identityEntity && record.suitecrm_id) {
      const bindings = await client.query<{ id: string }>(`SELECT id::text FROM ${table}
        WHERE lower(suitecrm_id)=lower($1) OR lower(reference_code)=lower($2) ORDER BY id FOR SHARE`, [record.suitecrm_id, record.reference_code])
      if (bindings.rows.length !== 1 || bindings.rows[0].id !== record.id) throw new Error('CRM deletion binding is ambiguous')
    }
    const sourcePayload = record.source_payload && typeof record.source_payload === 'object'
      ? record.source_payload
      : {}
    if (['true', '1', 'yes'].includes(String(sourcePayload.archived ?? '').toLowerCase())) {
      return { archived: true, changed: false, referenceCode: record.reference_code, suiteCrmDeleteQueued: false }
    }

    const archivedAt = new Date().toISOString()
    await client.query(
      `UPDATE ${table}
       SET source_payload = source_payload || $3::jsonb,
         updated_by = $4, updated_at = now()
       WHERE pipeline_id = $1::uuid AND id = $2::uuid`,
      [
        input.pipelineId,
        input.id,
        JSON.stringify({
          archived: true,
          archivedAt,
          archivedBy: input.actorEmail,
          archivedSource: input.archiveSource || 'clawpilot',
        }),
        input.actorEmail,
      ],
    )
    await client.query(
      `DELETE FROM sync_outbox
       WHERE target_system = 'suitecrm'
         AND aggregate_type = $1
         AND aggregate_id = $2
         AND ((operation IN ('upsert_record', 'reproject_record') AND status <> 'processing')
           OR (operation = 'patch_account_description' AND status IN ('queued', 'failed', 'dead')))`,
      [`crm_${input.entity}`, input.id],
    )
    if (record.suitecrm_id && input.emitSuiteCrmOutbox !== false) {
      await client.query(
        `INSERT INTO sync_outbox (
           aggregate_type, aggregate_id, operation, target_system, payload,
           status, idempotency_key, attempts, created_at, available_at, updated_at
         )
         VALUES ($1, $2, 'delete_record', 'suitecrm', $3::jsonb,
           'queued', $4, 0, now(), now(), now())
         ON CONFLICT (target_system, idempotency_key)
         WHERE idempotency_key IS NOT NULL
         DO UPDATE SET
           payload = EXCLUDED.payload,
           status = CASE WHEN sync_outbox.status = 'processing' THEN sync_outbox.status ELSE 'queued' END,
           attempts = CASE WHEN sync_outbox.status = 'processing' THEN sync_outbox.attempts ELSE 0 END,
           last_error = CASE WHEN sync_outbox.status = 'processing' THEN sync_outbox.last_error ELSE NULL END,
           available_at = CASE WHEN sync_outbox.status = 'processing' THEN sync_outbox.available_at ELSE now() END,
           processed_at = CASE WHEN sync_outbox.status = 'processing' THEN sync_outbox.processed_at ELSE NULL END,
           updated_at = now()`,
        [
          `crm_${input.entity}`,
          input.id,
          JSON.stringify({
            entity: input.entity,
            pipelineId: input.pipelineId,
            localId: input.id,
            suiteCrmId: record.suitecrm_id,
            ...(record.suitecrm_module ? { suiteCrmModule: record.suitecrm_module } : {}),
            attributes: identityEntity ? { global_id_c: record.reference_code } : {},
          }),
          `crm-archive:${input.entity}:${input.id}`,
        ],
      )
    }
    await client.query(
      `UPDATE short_links
       SET deleted_at = COALESCE(deleted_at, now()), disabled_at = COALESCE(disabled_at, now()), updated_at = now()
       WHERE source_app = 'clawpilot-crm'
         AND slug = ANY($1::text[])
         AND deleted_at IS NULL`,
      [[record.reference_code, `mail-${record.reference_code}`]],
    )
    await recordAuditEvent({
      actor: input.actorEmail,
      eventType: 'crm.record.archived',
      aggregateType: `crm_${input.entity}`,
      aggregateId: input.id,
      eventKey: `crm-archive:${input.entity}:${input.id}`,
      payload: {
        pipelineId: input.pipelineId,
        referenceCode: record.reference_code,
        archivedAt,
        suiteCrmDeleteQueued: Boolean(record.suitecrm_id && input.emitSuiteCrmOutbox !== false),
        archiveSource: input.archiveSource || 'clawpilot',
        message: `${record.reference_code} archived`,
      },
    }, client)
    return { archived: true, changed: true, referenceCode: record.reference_code,
      suiteCrmDeleteQueued: Boolean(record.suitecrm_id && input.emitSuiteCrmOutbox !== false) }
  })
}

export async function convertCrmLeadInPostgres(input: {
  pipelineId: string
  leadId: string
  actorEmail: string
  customerParentId: string
  customerParentSuiteCrmId: string
  accountName?: string
  opportunityName?: string
  opportunityValue?: number
}) {
  return withTransaction(async (client) => {
    // Conversion also stages a Notes interaction; its INSERT takes the same
    // inventory statement fence even though it is not a native Email.
    await lockCrmNativeEmailAuthorityWithClient(client)
    await lockCrmMutation(client, `crm-lead-convert:${input.pipelineId}:${input.leadId}`)
    const selected = await client.query<Record<string, unknown>>(
      `SELECT lead.*, organization.name AS organization_name,
         organization.suitecrm_id AS organization_suitecrm_id
       FROM crm_leads lead
       LEFT JOIN crm_organizations organization
         ON organization.pipeline_id = lead.pipeline_id
        AND organization.id = lead.organization_id
       WHERE lead.pipeline_id = $1::uuid AND lead.id = $2::uuid
         AND ${activeCrmRecordSql('lead')}
       FOR UPDATE OF lead`,
      [input.pipelineId, input.leadId],
    )
    const lead = selected.rows[0]
    if (!lead) throw new Error('CRM lead not found')
    const convertedContactId = nullable(lead.converted_contact_id)
    const convertedOpportunityId = nullable(lead.converted_opportunity_id)
    if (Boolean(convertedContactId) !== Boolean(convertedOpportunityId)) {
      throw new Error('CRM lead conversion state is incomplete')
    }
    if (convertedContactId && convertedOpportunityId) {
      const existing = await client.query<{
        contact_reference_code: string
        opportunity_reference_code: string
        organization_reference_code: string
      }>(
        `SELECT contact.reference_code AS contact_reference_code,
           opportunity.reference_code AS opportunity_reference_code,
           organization.reference_code AS organization_reference_code
         FROM crm_contacts contact
         JOIN crm_opportunities opportunity
           ON opportunity.pipeline_id = contact.pipeline_id
          AND opportunity.id = $3::uuid
         JOIN crm_organizations organization
           ON organization.pipeline_id = contact.pipeline_id
          AND organization.id = contact.organization_id
         WHERE contact.pipeline_id = $1::uuid AND contact.id = $2::uuid
         LIMIT 1`,
        [input.pipelineId, convertedContactId, convertedOpportunityId],
      )
      if (!existing.rows[0]) throw new Error('CRM lead conversion relationships were not found')
      return {
        created: false,
        leadReferenceCode: clean(lead.reference_code),
        accountReferenceCode: existing.rows[0].organization_reference_code,
        contactReferenceCode: existing.rows[0].contact_reference_code,
        opportunityReferenceCode: existing.rows[0].opportunity_reference_code,
      }
    }

    const fullName = clean(lead.full_name)
    const nameParts = fullName.split(/\s+/).filter(Boolean)
    const firstName = clean(lead.first_name) || nameParts[0] || fullName
    const lastName = clean(lead.last_name) || nameParts.slice(1).join(' ')
    const companyName = clean(input.accountName) || clean(lead.company_name) || `${fullName} Account`
    const owner = clean(lead.assigned_to)
    const sourcePayload = lead.source_payload && typeof lead.source_payload === 'object' && !Array.isArray(lead.source_payload)
      ? lead.source_payload as Record<string, unknown>
      : {}

    let organization = {
      id: nullable(lead.organization_id),
      suiteCrmId: nullable(lead.organization_suitecrm_id),
      referenceCode: '',
      name: clean(lead.organization_name),
    }
    let accountCreated = false
    if (organization.id) {
      const existingOrganization = await client.query<{ reference_code: string }>(
        `SELECT reference_code FROM crm_organizations
         WHERE pipeline_id = $1::uuid AND id = $2::uuid LIMIT 1`,
        [input.pipelineId, organization.id],
      )
      organization.referenceCode = existingOrganization.rows[0]?.reference_code || ''
    } else {
      const stagedOrganization = await stageCrmRecordWithClient(client, {
        entity: 'organizations',
        pipelineId: input.pipelineId,
        sourceKey: `lead-conversion:${input.leadId}:organization`,
        actorEmail: input.actorEmail,
        sourcePayload: { source: 'clawpilot_lead_conversion', leadId: input.leadId },
        fields: {
          parentOrganizationId: input.customerParentId,
          parentOrganizationSuiteCrmId: input.customerParentSuiteCrmId,
          relationshipType: 'customer',
          name: companyName,
          accountManager: owner,
          description: clean(lead.description),
        },
      })
      organization = {
        id: stagedOrganization.id,
        suiteCrmId: stagedOrganization.suiteCrmId,
        referenceCode: stagedOrganization.referenceCode,
        name: companyName,
      }
      accountCreated = true
    }
    if (!organization.id || !organization.suiteCrmId) throw new Error('CRM lead account could not be resolved')

    const contact = await stageCrmRecordWithClient(client, {
      entity: 'contacts',
      pipelineId: input.pipelineId,
      sourceKey: `lead-conversion:${input.leadId}:contact`,
      actorEmail: input.actorEmail,
      sourcePayload: { source: 'clawpilot_lead_conversion', leadId: input.leadId },
      fields: {
        organizationId: organization.id,
        organizationSuiteCrmId: organization.suiteCrmId,
        firstName,
        lastName,
        fullName,
        accountManager: owner,
        jobTitle: clean(lead.job_title),
        email: clean(lead.email),
        phoneWork: clean(lead.phone_work),
        phoneMobile: clean(lead.phone_mobile),
        description: clean(lead.description),
        emailOptOut: lead.email_opt_out === true,
      },
    })
    const opportunityName = clean(input.opportunityName) || `${organization.name || companyName} - ${fullName}`
    const opportunity = await stageCrmRecordWithClient(client, {
      entity: 'opportunities',
      pipelineId: input.pipelineId,
      sourceKey: `lead-conversion:${input.leadId}:opportunity`,
      actorEmail: input.actorEmail,
      sourcePayload: { source: 'clawpilot_lead_conversion', leadId: input.leadId },
      fields: {
        organizationId: organization.id,
        organizationSuiteCrmId: organization.suiteCrmId,
        contactIds: [contact.id],
        name: opportunityName,
        organization: organization.name || companyName,
        owner,
        status: 'Open',
        stage: 'Identified Lead',
        source: clean(lead.lead_source),
        value: Math.max(0, finite(input.opportunityValue)),
        probability: 10,
        notes: clean(lead.description),
      },
    })
    const convertedAt = new Date().toISOString()
    await stageCrmRecordWithClient(client, {
      entity: 'leads',
      pipelineId: input.pipelineId,
      localId: input.leadId,
      sourceKey: clean(lead.source_key),
      actorEmail: input.actorEmail,
      sourcePayload: {
        ...sourcePayload,
        source: clean(sourcePayload.source) || 'clawpilot',
        convertedAt,
        convertedBy: input.actorEmail,
        conversion: {
          organizationId: organization.id,
          contactId: contact.id,
          opportunityId: opportunity.id,
        },
      },
      fields: {
        organizationId: organization.id,
        organizationSuiteCrmId: organization.suiteCrmId,
        convertedContactId: contact.id,
        convertedOpportunityId: opportunity.id,
        firstName,
        lastName,
        fullName,
        companyName,
        jobTitle: clean(lead.job_title),
        email: clean(lead.email),
        phoneWork: clean(lead.phone_work),
        phoneMobile: clean(lead.phone_mobile),
        status: 'Converted',
        source: clean(lead.lead_source),
        assignedTo: owner,
        description: clean(lead.description),
        emailOptOut: lead.email_opt_out === true,
      },
    })
    const meetings = await client.query(
      `UPDATE crm_meetings
       SET organization_id = COALESCE(organization_id, $3::uuid),
         contact_id = COALESCE(contact_id, $4::uuid),
         opportunity_id = COALESCE(opportunity_id, $5::uuid), updated_at = now()
       WHERE pipeline_id = $1::uuid AND lead_id = $2::uuid`,
      [input.pipelineId, input.leadId, organization.id, contact.id, opportunity.id],
    )
    const interactions = await client.query(
      `UPDATE crm_interactions
       SET organization_id = COALESCE(organization_id, $3::uuid),
         contact_id = COALESCE(contact_id, $4::uuid),
         opportunity_id = COALESCE(opportunity_id, $5::uuid), updated_at = now()
       WHERE pipeline_id = $1::uuid AND lead_id = $2::uuid`,
      [input.pipelineId, input.leadId, organization.id, contact.id, opportunity.id],
    )
    const activity = await stageCrmRecordWithClient(client, {
      entity: 'interactions',
      pipelineId: input.pipelineId,
      sourceKey: `lead-conversion:${input.leadId}:activity`,
      actorEmail: input.actorEmail,
      sourcePayload: { source: 'clawpilot_lead_conversion', leadId: input.leadId },
      fields: {
        organizationId: organization.id,
        contactId: contact.id,
        leadId: input.leadId,
        opportunityId: opportunity.id,
        parentSuiteCrmId: opportunity.suiteCrmId,
        parentSuiteCrmType: 'Opportunities',
        interactionType: 'note',
        subject: `Lead converted: ${fullName}`,
        agentEmail: input.actorEmail,
        agentName: input.actorEmail,
        occurredAt: convertedAt,
        description: `Converted to ${organization.referenceCode}, ${contact.referenceCode}, and ${opportunity.referenceCode}.`,
        direction: 'internal',
        deliveryStatus: 'logged',
      },
    })
    await recordAuditEvent({
      actor: input.actorEmail,
      eventType: 'crm.lead.converted',
      aggregateType: 'crm_leads',
      aggregateId: input.leadId,
      eventKey: `crm-lead-convert:${input.leadId}`,
      payload: {
        pipelineId: input.pipelineId,
        leadReferenceCode: clean(lead.reference_code),
        organizationId: organization.id,
        organizationReferenceCode: organization.referenceCode,
        contactId: contact.id,
        contactReferenceCode: contact.referenceCode,
        opportunityId: opportunity.id,
        opportunityReferenceCode: opportunity.referenceCode,
        owner,
        activityId: activity.id,
        relatedMeetingsUpdated: meetings.rowCount || 0,
        relatedInteractionsUpdated: interactions.rowCount || 0,
        message: `${fullName} converted to an account, contact, and opportunity`,
      },
    }, client)
    return {
      created: true,
      accountCreated,
      leadReferenceCode: clean(lead.reference_code),
      accountReferenceCode: organization.referenceCode,
      contactReferenceCode: contact.referenceCode,
      opportunityReferenceCode: opportunity.referenceCode,
      activityReferenceCode: activity.referenceCode,
    }
  })
}

export async function createCrmOpportunityInPostgres(input: StageOpportunityInput): Promise<{
  opportunity: CrmOpportunity
  created: boolean
}> {
  return withTransaction(async (client) => {
    const mutationKey = `crm-opportunity-create:${input.pipelineId}:${clean(input.sourceKey)}`
    const requestFingerprint = crmSourceHash({ fields: input.fields, sourcePayload: input.sourcePayload || {} })
    await lockCrmMutation(client, mutationKey)
    const receipt = await client.query<{ aggregate_id: string; request_fingerprint: string | null }>(
      `SELECT aggregate_id, payload->>'requestFingerprint' AS request_fingerprint
       FROM audit_events WHERE event_key = $1 LIMIT 1`,
      [mutationKey],
    )
    if (receipt.rows[0]) {
      if (receipt.rows[0].request_fingerprint && receipt.rows[0].request_fingerprint !== requestFingerprint) {
        throw new Error('Idempotency-Key was already used with a different opportunity payload')
      }
      const replayed = await client.query<Record<string, unknown>>(
        `SELECT * FROM crm_opportunities
         WHERE pipeline_id = $1::uuid AND id = $2::uuid
         LIMIT 1`,
        [input.pipelineId, receipt.rows[0].aggregate_id],
      )
      if (!replayed.rows[0]) throw new Error('Opportunity not found')
      const [opportunity] = await hydrateOpportunityRowsWithClient(client, replayed.rows, input.pipelineId)
      return { opportunity, created: false }
    }

    const existing = await client.query<Record<string, unknown>>(
      `SELECT * FROM crm_opportunities
       WHERE pipeline_id = $1::uuid AND source_key = $2
       LIMIT 1`,
      [input.pipelineId, clean(input.sourceKey)],
    )
    if (existing.rows[0]) {
      await recordAuditEvent({
        actor: input.actorEmail,
        eventType: 'pipeline.opportunity.created',
        aggregateType: 'crm_opportunity',
        aggregateId: String(existing.rows[0].id),
        eventKey: mutationKey,
        organizationId: nullable(existing.rows[0].organization_id),
        payload: { pipelineId: input.pipelineId, requestFingerprint: null, recoveredReceipt: true },
      }, client)
      const [opportunity] = await hydrateOpportunityRowsWithClient(client, existing.rows, input.pipelineId)
      return { opportunity, created: false }
    }

    const staged = await stageCrmRecordWithClient(client, input)
    const created = await client.query<Record<string, unknown>>(
      `SELECT * FROM crm_opportunities
       WHERE pipeline_id = $1::uuid AND id = $2::uuid
       LIMIT 1`,
      [input.pipelineId, staged.id],
    )
    await recordAuditEvent({
      actor: input.actorEmail,
      eventType: 'pipeline.opportunity.created',
      aggregateType: 'crm_opportunity',
      aggregateId: staged.id,
      eventKey: mutationKey,
      organizationId: input.fields.organizationId || null,
      payload: { pipelineId: input.pipelineId, requestFingerprint },
    }, client)
    const [opportunity] = await hydrateOpportunityRowsWithClient(client, created.rows, input.pipelineId)
    return { opportunity, created: true }
  })
}

export async function updateCrmOpportunityInPostgres(input: {
  pipelineId: string
  opportunityId: string
  mutationKey: string
  expectedUpdatedAt: string
  actorEmail: string
  fields: StageOpportunityInput['fields']
}): Promise<{
  opportunity: CrmOpportunity
  applied: boolean
  replayed: boolean
  conflict: boolean
}> {
  return withTransaction(async (client) => {
    const receiptKey = `pipeline-opportunity-update:${input.mutationKey}`
    const requestFingerprint = crmSourceHash({
      expectedUpdatedAt: input.expectedUpdatedAt,
      fields: input.fields,
    })
    await lockCrmMutation(client, receiptKey)
    const receipt = await client.query<{ request_fingerprint: string | null }>(
      `SELECT payload->>'requestFingerprint' AS request_fingerprint
       FROM audit_events WHERE event_key = $1 LIMIT 1`,
      [receiptKey],
    )
    if (receipt.rows[0]) {
      if (
        receipt.rows[0].request_fingerprint
        && receipt.rows[0].request_fingerprint !== requestFingerprint
      ) {
        throw new Error('Idempotency-Key was already used with a different opportunity update')
      }
      const replayed = await client.query<Record<string, unknown>>(
        `SELECT * FROM crm_opportunities
         WHERE pipeline_id = $1::uuid AND id = $2::uuid
         LIMIT 1`,
        [input.pipelineId, input.opportunityId],
      )
      if (!replayed.rows[0]) throw new Error('Opportunity not found')
      const [opportunity] = await hydrateOpportunityRowsWithClient(client, replayed.rows, input.pipelineId)
      return { opportunity, applied: false, replayed: true, conflict: false }
    }

    const locked = await client.query<Record<string, unknown>>(
      `SELECT opportunity.*, organization.suitecrm_id AS organization_suitecrm_id
       FROM crm_opportunities opportunity
       LEFT JOIN crm_organizations organization ON organization.id = opportunity.organization_id
       WHERE opportunity.pipeline_id = $1::uuid AND opportunity.id = $2::uuid
       FOR UPDATE OF opportunity`,
      [input.pipelineId, input.opportunityId],
    )
    const row = locked.rows[0]
    if (!row) throw new Error('Opportunity not found')
    const [current] = await hydrateOpportunityRowsWithClient(client, [row], input.pipelineId)
    if (current.updatedAt !== input.expectedUpdatedAt) {
      return { opportunity: current, applied: false, replayed: false, conflict: true }
    }

    await stageCrmRecordWithClient(client, {
      entity: 'opportunities',
      pipelineId: input.pipelineId,
      localId: current.id,
      sourceKey: current.sourceKey,
      sourcePayload: { source: 'clawpilot-pipeline' },
      actorEmail: input.actorEmail,
      fields: {
        ...input.fields,
        organizationId: current.organizationId,
        organizationSuiteCrmId: nullable(row.organization_suitecrm_id),
        contactIds: input.fields.contactIds ?? current.contactIds,
        productIds: input.fields.productIds ?? current.productIds,
        ownerContactId: input.fields.ownerContactId === undefined ? current.ownerContactId : input.fields.ownerContactId,
      },
    })
    await recordAuditEvent({
      actor: input.actorEmail,
      eventType: 'pipeline.opportunity.updated',
      aggregateType: 'crm_opportunity',
      aggregateId: current.id,
      eventKey: receiptKey,
      organizationId: current.organizationId,
      payload: {
        pipelineId: input.pipelineId,
        opportunityId: current.id,
        requestFingerprint,
      },
    }, client)
    const updated = await client.query<Record<string, unknown>>(
      `SELECT * FROM crm_opportunities
       WHERE pipeline_id = $1::uuid AND id = $2::uuid
       LIMIT 1`,
      [input.pipelineId, input.opportunityId],
    )
    const [opportunity] = await hydrateOpportunityRowsWithClient(client, updated.rows, input.pipelineId)
    return { opportunity, applied: true, replayed: false, conflict: false }
  })
}

export function normalizeCrmDescription(value: unknown): string {
  const normalized = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
  if (normalized.length > 10_000) throw new Error('CRM description must be 10,000 characters or fewer')
  return normalized
}

export type UpdateCrmDescriptionInput = {
  pipelineId: string
  entity: 'organizations' | 'contacts'
  id: string
  description: unknown
  actorEmail: string
}

/** This is not generic CRM restaging. It preserves Account source identity,
 * profile fields, and short links and queues only an existing Account patch.
 * The gateway has already taken the native authority and CRM lifecycle locks. */
export async function stageFractionalAccountDescriptionWithClient(client: PoolClient, input: {
  pipelineId: string; id: string; referenceCode: string; description: string; actorEmail: string
}): Promise<boolean> {
  const selected = await client.query<{
    suitecrm_id: string; source_hash: string; source_key: string; description: string | null; name: string
  }>(`SELECT suitecrm_id, source_hash, source_key, description, name FROM crm_organizations
    WHERE id=$1::uuid AND pipeline_id=$2::uuid AND reference_code=$3 AND workspace_organization_id IS NULL
      AND lower(btrim(account_type))='customer' AND suitecrm_id IS NOT NULL
      AND sync_status='synced' AND suitecrm_synced_at IS NOT NULL
      AND ${activeCrmRecordSql('crm_organizations')} FOR UPDATE`, [input.id, input.pipelineId, input.referenceCode])
  const before = selected.rows[0]
  if (!before) return false
  const description = normalizeCrmDescription(input.description)
  if (description !== input.description || description === (before.description ?? '')) return false
  const sourceHash = crmSourceHash({ kind: 'fractional-account-description-v1', previous: before.source_hash, description })
  const updated = await client.query(`UPDATE crm_organizations
    SET description=$4, source_hash=$5, sync_status='pending', sync_error=NULL, updated_by=$6, updated_at=now()
    WHERE id=$1::uuid AND pipeline_id=$2::uuid AND reference_code=$3 AND source_hash=$7
    RETURNING id`, [input.id, input.pipelineId, input.referenceCode, description, sourceHash, input.actorEmail, before.source_hash])
  if (updated.rowCount !== 1) throw new Error('Fractional Account description revision changed')
  const payload: SuiteCrmOutboxRecord = {
    entity: 'organizations', pipelineId: input.pipelineId, localId: input.id, suiteCrmId: before.suitecrm_id,
    attributes: { global_id_c: input.referenceCode, description },
    accountDescriptionPatch: { previousDescription: before.description ?? '' },
  }
  const key = `crm:organizations:description-v1:${input.id}:${sourceHash}`
  await client.query(`INSERT INTO sync_outbox (
      aggregate_type, aggregate_id, operation, target_system, payload, status, idempotency_key,
      created_at, available_at, updated_at
    ) VALUES ('crm_organizations',$1,'patch_account_description','suitecrm',$2::jsonb,'queued',$3,now(),now(),now())`,
  [input.id, JSON.stringify(payload), key])
  await recordAuditEvent({
    actor: input.actorEmail, eventType: 'crm.record.staged', aggregateType: 'crm_organizations',
    aggregateId: input.id, eventKey: `crm-stage:${key}`,
    payload: { pipelineId: input.pipelineId, sourceKey: before.source_key, referenceCode: input.referenceCode,
      recordTitle: before.name, message: 'Fractional folder Account description queued for CRM synchronization' },
  }, client)
  return true
}

export async function updateCrmDescriptionWithClient(client: PoolClient, input: UpdateCrmDescriptionInput) {
  const description = normalizeCrmDescription(input.description)
  if (input.entity === 'organizations') {
    const result = await client.query<Record<string, unknown>>(
      `SELECT organization.*, parent.suitecrm_id AS parent_suitecrm_id
       FROM crm_organizations organization
       LEFT JOIN crm_organizations parent ON parent.id = organization.parent_organization_id
       WHERE organization.pipeline_id = $1::uuid AND organization.id = $2::uuid
       LIMIT 1`,
      [input.pipelineId, input.id],
    )
    const row = result.rows[0]
    if (!row) throw new Error('CRM organization was not found')
    const sourcePayload = row.source_payload && typeof row.source_payload === 'object' && !Array.isArray(row.source_payload)
      ? row.source_payload as Record<string, unknown>
      : {}
    return stageCrmRecordWithClient(client, {
      entity: 'organizations',
      pipelineId: input.pipelineId,
      localId: input.id,
      sourceKey: clean(row.source_key),
      sourceSheetId: nullable(row.source_sheet_id),
      sourceRowNumber: row.source_row_number === null ? null : Number(row.source_row_number),
      sourcePayload,
      actorEmail: input.actorEmail,
      fields: {
        parentOrganizationId: nullable(row.parent_organization_id),
        parentOrganizationSuiteCrmId: nullable(row.parent_suitecrm_id),
        workspaceOrganizationId: nullable(row.workspace_organization_id),
        relationshipType: (row.relationship_type || 'customer') as StageOrganizationInput['fields']['relationshipType'],
        priority: clean(row.priority),
        name: clean(row.name),
        accountType: clean(row.account_type),
        accountManager: clean(row.account_manager),
        website: clean(row.website),
        linkedinUrl: clean(row.linkedin_url),
        phone: clean(row.phone),
        email: clean(row.email),
        emailOptOut: row.email_opt_out === true,
        address: clean(row.billing_address_street),
        city: clean(row.billing_address_city),
        state: clean(row.billing_address_state),
        postalCode: clean(row.billing_address_postal_code),
        country: clean(row.billing_address_country),
        description,
      },
    })
  }

  const result = await client.query<Record<string, unknown>>(
    `SELECT contact.*, organization.suitecrm_id AS organization_suitecrm_id,
       app_user.contact_reference_code AS app_user_contact_reference_code
     FROM crm_contacts contact
     JOIN crm_organizations organization ON organization.id = contact.organization_id
     LEFT JOIN app_users app_user ON app_user.email = contact.app_user_email
     WHERE contact.pipeline_id = $1::uuid AND contact.id = $2::uuid
     LIMIT 1`,
    [input.pipelineId, input.id],
  )
  const row = result.rows[0]
  if (!row) throw new Error('CRM contact was not found')
  const sourcePayload = row.source_payload && typeof row.source_payload === 'object' && !Array.isArray(row.source_payload)
    ? row.source_payload as Record<string, unknown>
    : {}
  return stageCrmRecordWithClient(client, {
    entity: 'contacts',
    pipelineId: input.pipelineId,
    localId: input.id,
    sourceKey: clean(row.source_key),
    sourceSheetId: nullable(row.source_sheet_id),
    sourceRowNumber: row.source_row_number === null ? null : Number(row.source_row_number),
    sourcePayload,
    actorEmail: input.actorEmail,
    fields: {
      organizationId: clean(row.organization_id),
      organizationSuiteCrmId: clean(row.organization_suitecrm_id),
      appUserEmail: nullable(row.app_user_email),
      appUserContactReferenceCode: nullable(row.app_user_contact_reference_code),
      priority: clean(row.priority),
      firstName: clean(row.first_name),
      lastName: clean(row.last_name),
      fullName: clean(row.full_name),
      contactType: clean(row.contact_type),
      accountManager: clean(row.account_manager),
      jobTitle: clean(row.job_title),
      email: clean(row.email),
      linkedinUrl: clean(row.linkedin_url),
      phoneWork: clean(row.phone_work),
      phoneMobile: clean(row.phone_mobile),
      address: clean(row.primary_address_street),
      city: clean(row.primary_address_city),
      state: clean(row.primary_address_state),
      postalCode: clean(row.primary_address_postal_code),
      country: clean(row.primary_address_country),
      description,
      emailOptOut: row.email_opt_out === true,
    },
  })
}

export async function updateCrmDescriptionInPostgres(input: UpdateCrmDescriptionInput) {
  return withTransaction((client) => updateCrmDescriptionWithClient(client, input))
}

export async function ensurePipelineCrmHierarchy(input: {
  pipelineId: string
  actorEmail: string
}) {
  const pipelineResult = await query<{
    owner_email: string
    workspace_organization_id: string | null
  }>(
    `SELECT owner_email, workspace_organization_id::text
     FROM pipeline_spaces
     WHERE id = $1::uuid
     LIMIT 1`,
    [input.pipelineId],
  )
  const pipeline = pipelineResult.rows[0]
  if (!pipeline) throw new Error('Pipeline was not found')

  let workspaceOrganizationId = pipeline.workspace_organization_id
  if (!workspaceOrganizationId) {
    const organization = await ensurePrimaryWorkspaceOrganization(pipeline.owner_email)
    workspaceOrganizationId = organization.id
    await query(
      `UPDATE pipeline_spaces
       SET workspace_organization_id = $2::uuid, updated_at = now()
       WHERE id = $1::uuid`,
      [input.pipelineId, workspaceOrganizationId],
    )
  }

  const lineage = await workspaceOrganizationAncestors(workspaceOrganizationId)
  if (lineage.length === 0) throw new Error('Pipeline organization hierarchy was not found')
  const staged: Array<{
    id: string
    suiteCrmId: string
    referenceCode: string
    shortUrl: string | null
    workspaceOrganizationId: string
    name: string
  }> = []
  const stagedByWorkspaceOrganization = new Map<string, { id: string; suiteCrmId: string }>()

  async function stageWorkspaceOrganization(inputOrganization: {
    id: string
    referenceCode: string
    name: string
    organizationType: 'root' | 'member'
  }, parentRecord: { id: string; suiteCrmId: string } | null) {
    const existing = await query<Record<string, unknown>>(
      `SELECT *
       FROM crm_organizations
       WHERE pipeline_id = $1::uuid AND reference_code = $2
       LIMIT 1`,
      [input.pipelineId, inputOrganization.referenceCode],
    )
    const current = existing.rows[0]
    const sourcePayload = current?.source_payload && typeof current.source_payload === 'object'
      ? current.source_payload as Record<string, unknown>
      : {}
    return stageCrmRecordInPostgres({
      entity: 'organizations',
      pipelineId: input.pipelineId,
      localId: current ? String(current.id) : null,
      sourceKey: `workspace:${inputOrganization.id}`,
      sourceSheetId: nullable(current?.source_sheet_id),
      sourceRowNumber: current?.source_row_number === null || current?.source_row_number === undefined
        ? null
        : Number(current.source_row_number),
      actorEmail: input.actorEmail,
      sourcePayload: {
        ...sourcePayload,
        source: 'clawpilot_workspace',
        workspaceOrganizationId: inputOrganization.id,
      },
      fields: {
        name: inputOrganization.name,
        workspaceOrganizationId: inputOrganization.id,
        workspaceOrganizationReferenceCode: inputOrganization.referenceCode,
        parentOrganizationId: parentRecord?.id || null,
        parentOrganizationSuiteCrmId: parentRecord?.suiteCrmId || null,
        relationshipType: inputOrganization.organizationType === 'root' ? 'workspace_root' : 'workspace_member',
        accountType: clean(current?.account_type)
          || (inputOrganization.organizationType === 'root' ? 'Parent organization' : 'Member organization'),
        priority: clean(current?.priority),
        accountManager: clean(current?.account_manager),
        website: clean(current?.website),
        linkedinUrl: clean(current?.linkedin_url),
        phone: clean(current?.phone),
        email: clean(current?.email),
        emailOptOut: current?.email_opt_out === true,
        address: clean(current?.billing_address_street),
        city: clean(current?.billing_address_city),
        state: clean(current?.billing_address_state),
        postalCode: clean(current?.billing_address_postal_code),
        country: clean(current?.billing_address_country),
        description: clean(current?.description),
      },
    })
  }

  let parent: { id: string; suiteCrmId: string } | null = null
  for (const organization of lineage) {
    const row = await stageWorkspaceOrganization(organization, parent)
    parent = row
    stagedByWorkspaceOrganization.set(organization.id, row)
    staged.push({ ...row, workspaceOrganizationId: organization.id, name: organization.name })
  }
  const customerParent = staged[staged.length - 1]

  const descendants = await query<{
    id: string
    reference_code: string
    parent_id: string
    name: string
    organization_type: 'root' | 'member'
  }>(
    `WITH RECURSIVE descendants AS (
       SELECT organization.id, organization.reference_code, organization.parent_id,
         organization.name, organization.organization_type, 1 AS depth,
         ARRAY[$1::uuid, organization.id] AS path
       FROM workspace_organizations organization
       WHERE organization.parent_id = $1::uuid
       UNION ALL
       SELECT child.id, child.reference_code, child.parent_id,
         child.name, child.organization_type, parent.depth + 1,
         parent.path || child.id
       FROM workspace_organizations child
       JOIN descendants parent ON child.parent_id = parent.id
       WHERE NOT child.id = ANY(parent.path)
     )
     SELECT id::text, reference_code, parent_id::text, name, organization_type
     FROM descendants
     ORDER BY depth, lower(name), id`,
    [workspaceOrganizationId],
  )
  const stagedDescendants: typeof staged = []
  for (const organization of descendants.rows) {
    const descendantParent = stagedByWorkspaceOrganization.get(organization.parent_id)
    if (!descendantParent) throw new Error('Workspace descendant hierarchy is incomplete')
    const row = await stageWorkspaceOrganization({
      id: organization.id,
      referenceCode: organization.reference_code,
      name: organization.name,
      organizationType: organization.organization_type,
    }, descendantParent)
    stagedByWorkspaceOrganization.set(organization.id, row)
    stagedDescendants.push({
      ...row,
      workspaceOrganizationId: organization.id,
      name: organization.name,
    })
  }

  const customers = await query<Record<string, unknown>>(
    `SELECT *
     FROM crm_organizations customer
     WHERE customer.pipeline_id = $1::uuid
       AND ${activeCrmRecordSql('customer')}
       AND relationship_type = 'customer'
       AND parent_organization_id IS NULL`,
    [input.pipelineId],
  )
  for (const customer of customers.rows) {
    await stageCrmRecordInPostgres({
      entity: 'organizations',
      pipelineId: input.pipelineId,
      localId: String(customer.id),
      sourceKey: String(customer.source_key),
      sourceSheetId: nullable(customer.source_sheet_id),
      sourceRowNumber: customer.source_row_number === null ? null : Number(customer.source_row_number),
      sourcePayload: customer.source_payload as Record<string, unknown>,
      actorEmail: input.actorEmail,
      fields: {
        parentOrganizationId: customerParent.id,
        parentOrganizationSuiteCrmId: customerParent.suiteCrmId,
        relationshipType: 'customer',
        priority: clean(customer.priority),
        name: clean(customer.name),
        accountType: clean(customer.account_type),
        accountManager: clean(customer.account_manager),
        website: clean(customer.website),
        linkedinUrl: clean(customer.linkedin_url),
        phone: clean(customer.phone),
        address: clean(customer.billing_address_street),
        city: clean(customer.billing_address_city),
        state: clean(customer.billing_address_state),
        postalCode: clean(customer.billing_address_postal_code),
        country: clean(customer.billing_address_country),
        description: clean(customer.description),
      },
    })
  }
  return { lineage: staged, descendants: stagedDescendants, customerParent }
}

export async function syncAppUserProfileToCrm(input: {
  email: string
  pipelineId: string
}) {
  const user = await requireActiveAppUser(input.email)
  const organizationPipeline = await query<{ id: string; workspace_organization_id: string }>(
    `SELECT pipeline.id::text, pipeline.workspace_organization_id::text
     FROM pipeline_spaces pipeline
     JOIN app_user_organization_memberships membership
       ON membership.user_email = $2
      AND membership.organization_id = pipeline.workspace_organization_id
      AND membership.status = 'active'
     WHERE pipeline.id = $1::uuid
     LIMIT 1`,
    [input.pipelineId, user.email],
  )
  if (!organizationPipeline.rows[0]) throw new Error('CRM profile synchronization requires an organization pipeline')
  const displayName = clean(user.displayName) || user.email.split('@')[0]
  const workspaceOrganization = await workspaceOrganizationById(
    organizationPipeline.rows[0].workspace_organization_id,
  )
  if (!workspaceOrganization) throw new Error('CRM profile workspace is not available')
  const hierarchy = await ensurePipelineCrmHierarchy({
    pipelineId: input.pipelineId,
    actorEmail: user.email,
  })
  const organization = hierarchy.lineage.find((candidate) => (
    candidate.workspaceOrganizationId === workspaceOrganization.id
  )) || hierarchy.customerParent
  const profileSourceKey = `profile:${user.email}`
  const contact = await withTransaction(async (client) => {
    // Match ordinary account/contact staging before locking the profile or
    // its joined organization rows. A CRM read can otherwise hold those rows
    // while waiting for control held by a concurrent hierarchy/staging write.
    await lockCrmNativeEmailAuthorityWithClient(client)
    await lockCrmMutation(client, `crm-record-lifecycle:${input.pipelineId}`)
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`crm-app-user-profile:${input.pipelineId}:${user.email}`],
    )
    const existingProfiles = await client.query<{
      id: string
      organization_id: string
      organization_suitecrm_id: string | null
      source_payload: Record<string, unknown> | null
    }>(
      `SELECT contact.id::text, contact.organization_id::text,
         organization.suitecrm_id AS organization_suitecrm_id,
         contact.source_payload
       FROM crm_contacts contact
       JOIN crm_organizations organization
         ON organization.pipeline_id = contact.pipeline_id
        AND organization.id = contact.organization_id
       WHERE contact.pipeline_id = $1::uuid
         AND (
           contact.app_user_email = $2
           OR contact.reference_code = $3
           OR contact.source_key = $4
           OR EXISTS (
             SELECT 1
             FROM crm_contact_source_aliases alias
             WHERE alias.pipeline_id = contact.pipeline_id
               AND alias.contact_id = contact.id
               AND alias.source_key = $4
           )
         )
       ORDER BY contact.created_at, contact.id
       FOR UPDATE`,
      [input.pipelineId, user.email, user.contactReferenceCode, profileSourceKey],
    )
    if (existingProfiles.rows.length > 1) {
      throw new Error('CRM profile identity resolves to multiple contacts')
    }
    const existingProfile = existingProfiles.rows[0]
    const profilePayload = {
      source: 'clawpilot_profile',
      userEmail: user.email,
      workspaceOrganizationId: workspaceOrganization.id,
      timezone: user.timezone,
      locale: user.locale,
    }
    const existingSourcePayload = (
      existingProfile?.source_payload
      && typeof existingProfile.source_payload === 'object'
      && !Array.isArray(existingProfile.source_payload)
    ) ? existingProfile.source_payload : {}
    return stageCrmRecordWithClient(client, {
      entity: 'contacts',
      pipelineId: input.pipelineId,
      localId: existingProfile?.id || null,
      sourceKey: profileSourceKey,
      fieldMode: existingProfile ? 'enrich' : 'replace',
      actorEmail: user.email,
      sourcePayload: existingProfile
        ? { ...existingSourcePayload, clawpilotProfile: profilePayload }
        : profilePayload,
      fields: {
        organizationId: existingProfile?.organization_id || organization.id,
        organizationSuiteCrmId: existingProfile
          ? existingProfile.organization_suitecrm_id
          : organization.suiteCrmId,
        appUserEmail: user.email,
        appUserContactReferenceCode: user.contactReferenceCode,
        fullName: displayName,
        email: user.email,
        jobTitle: clean(user.jobTitle),
        contactType: 'ClawPilot user',
        description: 'Managed from the ClawPilot user profile.',
      },
    })
  })
  return {
    workspaceOrganizationId: workspaceOrganization.id,
    organizationId: organization.id,
    organizationName: organization.name,
    organizationReferenceCode: organization.referenceCode,
    contactId: contact.id,
    contactReferenceCode: contact.referenceCode,
    appUserEmail: user.email,
    displayName,
  }
}

const RECOVERABLE_CRM_PROFILE_RECONCILIATION_ERRORS = new Set([
  'CRM profile identity resolves to multiple contacts',
  'Contact source and identity aliases resolve to different contacts',
  'Contact source alias conflicts with the supplied email',
  'Contact identity alias belongs to a different organization',
  'Contact source alias is already assigned to another contact',
])

export function isRecoverableCrmProfileReconciliationError(error: unknown) {
  return error instanceof Error
    && RECOVERABLE_CRM_PROFILE_RECONCILIATION_ERRORS.has(error.message)
}

export async function syncPipelineOwnerProfileToCrm(pipelineId: string) {
  const pipeline = await query<{ owner_email: string }>(
    `SELECT owner_email
     FROM pipeline_spaces
     WHERE id = $1::uuid
     LIMIT 1`,
    [pipelineId],
  )
  const ownerEmail = pipeline.rows[0]?.owner_email
  if (!ownerEmail) throw new Error('Pipeline was not found')
  return syncAppUserProfileToCrm({ email: ownerEmail, pipelineId })
}

export async function syncAppUserProfileToOwnedPipelines(email: string) {
  const user = await requireActiveAppUser(email)
  const pipelines = await query<{ id: string }>(
    `SELECT pipeline.id::text
     FROM pipeline_spaces pipeline
     JOIN app_user_organization_memberships membership
       ON membership.user_email = $1
      AND membership.organization_id = pipeline.workspace_organization_id
      AND membership.status = 'active'
     ORDER BY pipeline.created_at, pipeline.id`,
    [user.email],
  )
  const profiles = []
  for (const pipeline of pipelines.rows) {
    profiles.push(await syncAppUserProfileToCrm({ email: user.email, pipelineId: pipeline.id }))
  }
  return profiles
}

function organizationFromRow(row: Record<string, unknown>): CrmOrganization {
  return {
    id: String(row.id), referenceCode: clean(row.reference_code), shortUrl: crmReferenceShortUrl(row.reference_code),
    pipelineId: String(row.pipeline_id),
    parentOrganizationId: nullable(row.parent_organization_id),
    parentOrganizationName: clean(row.parent_organization_name),
    workspaceOrganizationId: nullable(row.workspace_organization_id),
    relationshipType: (row.relationship_type || 'customer') as CrmOrganization['relationshipType'],
    suiteCrmId: nullable(row.suitecrm_id),
    sourceKey: String(row.source_key), sourceRowNumber: row.source_row_number === null ? null : Number(row.source_row_number),
    priority: clean(row.priority), name: clean(row.name), accountType: clean(row.account_type), accountManager: clean(row.account_manager),
    website: clean(row.website), linkedinUrl: clean(row.linkedin_url), phone: clean(row.phone),
    email: clean(row.email), emailOptOut: row.email_opt_out === true, address: clean(row.billing_address_street),
    city: clean(row.billing_address_city), state: clean(row.billing_address_state), postalCode: clean(row.billing_address_postal_code),
    country: clean(row.billing_address_country), description: clean(row.description), syncStatus: row.sync_status as CrmOrganization['syncStatus'],
    syncError: nullable(row.sync_error), updatedAt: String(row.updated_at),
  }
}

function contactFromRow(row: Record<string, unknown>): CrmContact {
  return {
    id: String(row.id), referenceCode: clean(row.reference_code), shortUrl: crmReferenceShortUrl(row.reference_code),
    pipelineId: String(row.pipeline_id), organizationId: nullable(row.organization_id),
    organizationName: clean(row.organization_name), suiteCrmId: nullable(row.suitecrm_id), sourceKey: String(row.source_key),
    sourceRowNumber: row.source_row_number === null ? null : Number(row.source_row_number), priority: clean(row.priority),
    firstName: clean(row.first_name), lastName: clean(row.last_name), fullName: clean(row.full_name), contactType: clean(row.contact_type),
    accountManager: clean(row.account_manager), ownerUserReferenceCode: nullable(row.owner_user_reference_code),
    ownerEmail: nullable(row.owner_email), ownerDisplayName: clean(row.owner_display_name),
    jobTitle: clean(row.job_title), email: clean(row.email), linkedinUrl: clean(row.linkedin_url),
    phoneWork: clean(row.phone_work), phoneMobile: clean(row.phone_mobile), address: clean(row.primary_address_street),
    city: clean(row.primary_address_city), state: clean(row.primary_address_state), postalCode: clean(row.primary_address_postal_code),
    country: clean(row.primary_address_country), description: clean(row.description), emailOptOut: row.email_opt_out === true,
    pipelineUser: row.pipeline_user === true,
    managedIdentity: row.pipeline_user === true || row.contact_type === 'pipeline_user' || Boolean(row.app_user_email),
    syncStatus: row.sync_status as CrmContact['syncStatus'],
    syncError: nullable(row.sync_error), updatedAt: String(row.updated_at),
  }
}

function productFromRow(row: Record<string, unknown>): CrmProduct {
  return {
    id: String(row.id), referenceCode: clean(row.reference_code), shortUrl: crmReferenceShortUrl(row.reference_code),
    pipelineId: String(row.pipeline_id), suiteCrmId: nullable(row.suitecrm_id), sourceKey: String(row.source_key),
    sourceRowNumber: row.source_row_number === null ? null : Number(row.source_row_number), name: clean(row.name),
    sku: clean(row.sku), productType: clean(row.product_type), categoryId: nullable(row.category_id),
    category: clean(row.category), status: clean(row.status),
    price: finite(row.price), cost: finite(row.cost), currency: clean(row.currency) || 'USD', url: clean(row.url),
    description: clean(row.description),
    active: row.active !== false, packaging: null, salesChannels: [],
    syncStatus: row.sync_status as CrmProduct['syncStatus'], syncError: nullable(row.sync_error),
    updatedAt: String(row.updated_at),
  }
}

function opportunityFromRow(
  row: Record<string, unknown>,
  contacts: CrmOpportunity['contacts'] = [],
  products: CrmProduct[] = [],
  ownerContact: CrmOpportunity['ownerContact'] = null,
): CrmOpportunity {
  return {
    id: String(row.id), referenceCode: clean(row.reference_code), shortUrl: crmReferenceShortUrl(row.reference_code),
    pipelineId: String(row.pipeline_id), organizationId: nullable(row.organization_id), suiteCrmId: nullable(row.suitecrm_id),
    sourceKey: String(row.source_key), sourceRowNumber: row.source_row_number === null ? null : Number(row.source_row_number),
    priority: clean(row.priority), name: clean(row.name), owner: clean(row.owner_name), organization: clean(row.organization_name),
    status: clean(row.status), stage: clean(row.stage), lossReason: clean(row.loss_reason), source: clean(row.lead_source),
    value: finite(row.amount), probability: finite(row.probability), expectedClose: crmDateOnly(row.expected_close),
    notes: clean(row.description), contactIds: contacts.map((contact) => contact.id), contacts,
    ownerContactId: nullable(row.owner_contact_id), ownerContact,
    productIds: products.map((product) => product.id), products,
    syncStatus: row.sync_status as CrmOpportunity['syncStatus'], syncError: nullable(row.sync_error),
    updatedAt: String(row.updated_at),
  }
}

async function hydrateOpportunityRows(
  rows: Record<string, unknown>[],
  pipelineId: string,
  runQuery: (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
) {
  if (rows.length === 0) return []
  const opportunityIds = rows.map((row) => String(row.id))
  const relationshipResult = await runQuery(
    `SELECT relationship.opportunity_id::text, relationship.is_primary,
       contact.id::text, contact.reference_code, contact.full_name, contact.email,
       contact.phone_work, contact.phone_mobile, contact.job_title
     FROM crm_opportunity_contacts relationship
     JOIN crm_contacts contact
       ON contact.pipeline_id = relationship.pipeline_id
      AND contact.id = relationship.contact_id
     WHERE relationship.pipeline_id = $1::uuid
       AND relationship.opportunity_id = ANY($2::uuid[])
     ORDER BY relationship.opportunity_id, relationship.sort_order, contact.full_name, contact.id`,
    [pipelineId, opportunityIds],
  )
  const byOpportunity = new Map<string, CrmOpportunity['contacts']>()
  for (const relationship of relationshipResult.rows) {
    const opportunityId = String(relationship.opportunity_id)
    const contacts = byOpportunity.get(opportunityId) || []
    contacts.push({
      id: String(relationship.id),
      referenceCode: clean(relationship.reference_code),
      fullName: clean(relationship.full_name),
      email: clean(relationship.email),
      phoneWork: clean(relationship.phone_work),
      phoneMobile: clean(relationship.phone_mobile),
      jobTitle: clean(relationship.job_title),
      isPrimary: relationship.is_primary === true,
    })
    byOpportunity.set(opportunityId, contacts)
  }
  const productResult = await runQuery(
    `SELECT relationship.opportunity_id::text, product.*
     FROM crm_opportunity_products relationship
     JOIN crm_products product
       ON product.pipeline_id = relationship.pipeline_id
      AND product.id = relationship.product_id
     WHERE relationship.pipeline_id = $1::uuid
       AND relationship.opportunity_id = ANY($2::uuid[])
     ORDER BY relationship.opportunity_id, relationship.sort_order, product.name, product.id`,
    [pipelineId, opportunityIds],
  )
  const productsByOpportunity = new Map<string, CrmProduct[]>()
  for (const relationship of productResult.rows) {
    const opportunityId = String(relationship.opportunity_id)
    const products = productsByOpportunity.get(opportunityId) || []
    products.push(productFromRow(relationship))
    productsByOpportunity.set(opportunityId, products)
  }
  const ownerResult = await runQuery(
    `SELECT opportunity.id::text AS opportunity_id, contact.id::text, contact.reference_code,
       contact.full_name, contact.email, contact.phone_work, contact.phone_mobile, contact.job_title
     FROM crm_opportunities opportunity
     JOIN crm_contacts contact
       ON contact.pipeline_id = opportunity.pipeline_id
      AND contact.id = opportunity.owner_contact_id
     WHERE opportunity.pipeline_id = $1::uuid
       AND opportunity.id = ANY($2::uuid[])`,
    [pipelineId, opportunityIds],
  )
  const ownersByOpportunity = new Map<string, NonNullable<CrmOpportunity['ownerContact']>>()
  for (const owner of ownerResult.rows) {
    ownersByOpportunity.set(String(owner.opportunity_id), {
      id: String(owner.id),
      referenceCode: clean(owner.reference_code),
      fullName: clean(owner.full_name),
      email: clean(owner.email),
      phoneWork: clean(owner.phone_work),
      phoneMobile: clean(owner.phone_mobile),
      jobTitle: clean(owner.job_title),
      isPrimary: false,
    })
  }
  return rows.map((row) => opportunityFromRow(
    row,
    byOpportunity.get(String(row.id)) || [],
    productsByOpportunity.get(String(row.id)) || [],
    ownersByOpportunity.get(String(row.id)) || null,
  ))
}

function hydrateOpportunityRowsWithClient(client: PoolClient, rows: Record<string, unknown>[], pipelineId: string) {
  return hydrateOpportunityRows(rows, pipelineId, (text, values) => client.query<Record<string, unknown>>(text, values))
}

function hydrateOpportunityRowsWithPool(rows: Record<string, unknown>[], pipelineId: string) {
  return hydrateOpportunityRows(rows, pipelineId, (text, values) => query<Record<string, unknown>>(text, values))
}

function interactionFromRow(
  row: Record<string, unknown>,
  contacts: CrmInteraction['contacts'] = [],
  organizations: NonNullable<CrmInteraction['organizations']> = [],
): CrmInteraction {
  const metadata = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
    ? row.metadata as Record<string, unknown>
    : {}
  const communicationBindingSource = clean(metadata.communicationBindingSource)
  const fallbackContact = row.contact_id ? [{
    id: String(row.contact_id),
    referenceCode: clean(row.contact_reference_code),
    fullName: clean(row.contact_name),
    email: clean(row.contact_email),
    phoneWork: clean(row.contact_phone_work),
    phoneMobile: clean(row.contact_phone_mobile),
    jobTitle: clean(row.contact_job_title),
    isPrimary: true,
  }] : []
  const relatedContacts = contacts.length > 0 ? contacts : fallbackContact
  const primaryContact = relatedContacts.find((contact) => contact.isPrimary) || relatedContacts[0] || null
  const relatedOrganizations = organizations.length ? organizations : row.organization_id ? [{
    id: String(row.organization_id), referenceCode: clean(row.organization_reference_code),
    name: clean(row.organization_name), isPrimary: true,
  }] : []
  return {
    id: String(row.id), referenceCode: clean(row.reference_code), shortUrl: crmReferenceShortUrl(row.reference_code),
    pipelineId: String(row.pipeline_id), organizationId: nullable(row.organization_id), organizationName: clean(row.organization_name),
    organizationIds: relatedOrganizations.map((organization) => organization.id), organizations: relatedOrganizations,
    companyAssociationsReviewed: Boolean(metadata.reviewedGmailRecovery
      && typeof metadata.reviewedGmailRecovery === 'object' && !Array.isArray(metadata.reviewedGmailRecovery)),
    canonicalEmail: Boolean(row.canonical_source_id),
    contactId: primaryContact?.id || nullable(row.contact_id), contactName: primaryContact?.fullName || clean(row.contact_name),
    contactIds: relatedContacts.map((contact) => contact.id), contacts: relatedContacts,
    opportunityId: nullable(row.opportunity_id), opportunityName: clean(row.opportunity_name),
    leadId: nullable(row.lead_id), leadName: clean(row.lead_name),
    meetingId: nullable(row.meeting_id), meetingName: clean(row.meeting_name),
    campaignId: nullable(row.campaign_id), campaignName: clean(row.campaign_name),
    suiteCrmId: nullable(row.suitecrm_id), sourceKey: String(row.source_key),
    sourceRowNumber: row.source_row_number === null ? null : Number(row.source_row_number), interactionType: clean(row.interaction_type),
    suiteCrmModule: nullable(row.suitecrm_module) as CrmInteraction['suiteCrmModule'],
    activityStatus: nullable(row.activity_status) as CrmInteraction['activityStatus'],
    durationMinutes: row.duration_minutes === null || row.duration_minutes === undefined
      ? null
      : Number(row.duration_minutes),
    subject: clean(row.subject), agentEmail: nullable(row.agent_email), agentName: clean(row.agent_name),
    occurredAt: row.occurred_at
      ? Object.prototype.toString.call(row.occurred_at) === '[object Date]'
        ? (row.occurred_at as Date).toISOString()
        : String(row.occurred_at)
      : null,
    description: clean(row.description), direction: (row.direction || 'internal') as CrmInteraction['direction'],
    deliveryStatus: clean(row.delivery_status), providerMessageId: nullable(row.provider_message_id),
    providerThreadId: nullable(row.provider_thread_id),
    senderEmail: nullable(metadata.senderEmail),
    senderAccountEmail: nullable(metadata.senderAccountEmail),
    communicationBindingSource: ['organization', 'user-default', 'email-override'].includes(communicationBindingSource)
      ? communicationBindingSource as CrmInteraction['communicationBindingSource']
      : null,
    syncStatus: row.sync_status as CrmInteraction['syncStatus'], syncError: nullable(row.sync_error),
    updatedAt: String(row.updated_at),
  }
}

async function hydrateInteractionRows(
  rows: Record<string, unknown>[],
  pipelineId: string,
  runQuery: (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
) {
  if (rows.length === 0) return []
  const interactionIds = rows.map((row) => String(row.id))
  const relationshipResult = await runQuery(
    `SELECT relationship.interaction_id::text, relationship.is_primary,
       contact.id::text, contact.reference_code, contact.full_name, contact.email,
       contact.phone_work, contact.phone_mobile, contact.job_title,
       contact.organization_id::text, company.name AS organization_name,
       company.reference_code AS organization_reference_code
     FROM crm_interaction_contacts relationship
     JOIN crm_contacts contact
       ON contact.pipeline_id = relationship.pipeline_id
      AND contact.id = relationship.contact_id
     LEFT JOIN crm_organizations company
       ON company.pipeline_id = contact.pipeline_id AND company.id = contact.organization_id
     WHERE relationship.pipeline_id = $1::uuid
       AND relationship.interaction_id = ANY($2::uuid[])
     ORDER BY relationship.interaction_id, relationship.sort_order, contact.full_name, contact.id`,
    [pipelineId, interactionIds],
  )
  const byInteraction = new Map<string, CrmInteraction['contacts']>()
  for (const relationship of relationshipResult.rows) {
    const interactionId = String(relationship.interaction_id)
    const contacts = byInteraction.get(interactionId) || []
    contacts.push({
      id: String(relationship.id),
      referenceCode: clean(relationship.reference_code),
      fullName: clean(relationship.full_name),
      email: clean(relationship.email),
      phoneWork: clean(relationship.phone_work),
      phoneMobile: clean(relationship.phone_mobile),
      jobTitle: clean(relationship.job_title),
      isPrimary: relationship.is_primary === true,
      organizationId: nullable(relationship.organization_id),
      organizationName: clean(relationship.organization_name),
      organizationReferenceCode: nullable(relationship.organization_reference_code),
    })
    byInteraction.set(interactionId, contacts)
  }
  const organizationResult = await runQuery(
    `SELECT relationship.interaction_id::text, relationship.is_primary,
       organization.id::text, organization.reference_code, organization.name
     FROM crm_interaction_organizations relationship
     JOIN crm_organizations organization
       ON organization.pipeline_id = relationship.pipeline_id AND organization.id = relationship.organization_id
     WHERE relationship.pipeline_id = $1::uuid
       AND relationship.interaction_id = ANY($2::uuid[])
       AND ${activeCrmRecordSql('organization')}
     ORDER BY relationship.interaction_id, relationship.sort_order, organization.id`,
    [pipelineId, interactionIds],
  )
  const organizationsByInteraction = new Map<string, NonNullable<CrmInteraction['organizations']>>()
  for (const relationship of organizationResult.rows) {
    const interactionId = String(relationship.interaction_id)
    const organizations = organizationsByInteraction.get(interactionId) || []
    if (!organizations.some((organization) => organization.id === String(relationship.id))) organizations.push({
      id: String(relationship.id), referenceCode: clean(relationship.reference_code),
      name: clean(relationship.name), isPrimary: relationship.is_primary === true,
    })
    organizationsByInteraction.set(interactionId, organizations)
  }
  return rows.map((row) => interactionFromRow(row, byInteraction.get(String(row.id)) || [],
    organizationsByInteraction.get(String(row.id)) || []))
}

function hydrateInteractionRowsWithClient(client: PoolClient, rows: Record<string, unknown>[], pipelineId: string) {
  return hydrateInteractionRows(rows, pipelineId, (text, values) => client.query<Record<string, unknown>>(text, values))
}

function hydrateInteractionRowsWithPool(rows: Record<string, unknown>[], pipelineId: string) {
  return hydrateInteractionRows(rows, pipelineId, (text, values) => query<Record<string, unknown>>(text, values))
}

export async function listCrmProductCategoriesInPostgres(
  pipelineId: string,
): Promise<CrmProductCategory[]> {
  const result = await query<Record<string, unknown>>(
    `WITH RECURSIVE category_tree AS (
       SELECT category.id, category.pipeline_id, category.parent_id, category.name,
         category.name::text AS path, 0 AS depth, ARRAY[category.id] AS ancestry
       FROM crm_product_categories category
       WHERE category.pipeline_id = $1::uuid
         AND category.parent_id IS NULL
         AND category.active = true
       UNION ALL
       SELECT child.id, child.pipeline_id, child.parent_id, child.name,
         parent.path || ' / ' || child.name, parent.depth + 1,
         parent.ancestry || child.id
       FROM crm_product_categories child
       JOIN category_tree parent
         ON parent.pipeline_id = child.pipeline_id
        AND parent.id = child.parent_id
       WHERE child.active = true
         AND NOT child.id = ANY(parent.ancestry)
         AND parent.depth < 8
     )
     SELECT tree.id::text, tree.pipeline_id::text, tree.parent_id::text,
       tree.name, tree.path, tree.depth, count(product.id)::int AS product_count
     FROM category_tree tree
     LEFT JOIN crm_products product
       ON product.pipeline_id = tree.pipeline_id
      AND product.category_id = tree.id
      AND ${activeCrmRecordSql('product')}
     GROUP BY tree.id, tree.pipeline_id, tree.parent_id, tree.name, tree.path, tree.depth
     ORDER BY lower(tree.path), tree.id`,
    [pipelineId],
  )
  return result.rows.map((row) => ({
    id: String(row.id),
    pipelineId: String(row.pipeline_id),
    parentId: nullable(row.parent_id),
    name: clean(row.name),
    path: clean(row.path),
    depth: finite(row.depth),
    productCount: finite(row.product_count),
  }))
}

export async function createCrmProductCategoryInPostgres(input: {
  pipelineId: string
  parentId?: string | null
  name: string
  actorEmail: string
}): Promise<CrmProductCategory> {
  const name = clean(input.name)
  if (!name || name.length > 100) throw new Error('Product category name must be 1 to 100 characters')
  const id = await withTransaction(async (client) => {
    let parentDepth = -1
    if (input.parentId) {
      const parent = await client.query<{ depth: number }>(
        `WITH RECURSIVE ancestors AS (
           SELECT id, parent_id, 0 AS depth
           FROM crm_product_categories
           WHERE pipeline_id = $1::uuid AND id = $2::uuid AND active = true
           UNION ALL
           SELECT parent.id, parent.parent_id, ancestors.depth + 1
           FROM crm_product_categories parent
           JOIN ancestors ON ancestors.parent_id = parent.id
           WHERE parent.pipeline_id = $1::uuid AND parent.active = true AND ancestors.depth < 8
         )
         SELECT max(depth)::int AS depth FROM ancestors`,
        [input.pipelineId, input.parentId],
      )
      if (parent.rows[0]?.depth === null || parent.rows[0]?.depth === undefined) {
        throw new Error('Parent product category was not found in this pipeline')
      }
      parentDepth = Number(parent.rows[0].depth)
      if (parentDepth >= 7) throw new Error('Product category hierarchy cannot exceed 8 levels')
    }
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO crm_product_categories (
         pipeline_id, parent_id, name, created_by, updated_by
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $4)
       RETURNING id::text`,
      [input.pipelineId, input.parentId || null, name, input.actorEmail],
    ).catch((error: unknown) => {
      if ((error as { code?: string })?.code === '23505') {
        throw new Error('A product category with this name already exists under the selected parent')
      }
      throw error
    })
    await recordAuditEvent({
      actor: input.actorEmail,
      eventType: 'crm.product_category.created',
      aggregateType: 'crm_product_categories',
      aggregateId: inserted.rows[0].id,
      eventKey: `crm-product-category-created:${inserted.rows[0].id}`,
      payload: { pipelineId: input.pipelineId, parentId: input.parentId || null, name },
    }, client)
    return inserted.rows[0].id
  })
  const categories = await listCrmProductCategoriesInPostgres(input.pipelineId)
  const category = categories.find((item) => item.id === id)
  if (!category) throw new Error('Created product category could not be loaded')
  return category
}

function leadFromRow(row: Record<string, unknown>): CrmLead {
  return {
    id: String(row.id), referenceCode: clean(row.reference_code), shortUrl: crmReferenceShortUrl(row.reference_code),
    pipelineId: String(row.pipeline_id), organizationId: nullable(row.organization_id), organizationName: clean(row.organization_name),
    organizationReferenceCode: nullable(row.organization_reference_code),
    convertedContactId: nullable(row.converted_contact_id),
    convertedContactReferenceCode: nullable(row.converted_contact_reference_code),
    convertedContactName: clean(row.converted_contact_name),
    convertedOpportunityId: nullable(row.converted_opportunity_id),
    convertedOpportunityReferenceCode: nullable(row.converted_opportunity_reference_code),
    convertedOpportunityName: clean(row.converted_opportunity_name),
    suiteCrmId: nullable(row.suitecrm_id), sourceKey: String(row.source_key), firstName: clean(row.first_name),
    lastName: clean(row.last_name), fullName: clean(row.full_name), companyName: clean(row.company_name),
    jobTitle: clean(row.job_title), email: clean(row.email), phoneWork: clean(row.phone_work), phoneMobile: clean(row.phone_mobile),
    status: clean(row.status), source: clean(row.lead_source), assignedTo: clean(row.assigned_to), description: clean(row.description),
    emailOptOut: row.email_opt_out === true, syncStatus: row.sync_status as CrmLead['syncStatus'], syncError: nullable(row.sync_error),
    updatedAt: String(row.updated_at),
  }
}

function meetingFromRow(
  row: Record<string, unknown>,
  contacts: CrmOpportunity['contacts'] = [],
): CrmMeeting {
  const sourcePayload = row.source_payload && typeof row.source_payload === 'object' && !Array.isArray(row.source_payload)
    ? row.source_payload as Record<string, unknown>
    : {}
  const rawCalendarDeliveryStatus = clean(sourcePayload.calendarDeliveryStatus)
  const discovery = sourcePayload.calendarDiscovery && typeof sourcePayload.calendarDiscovery === 'object'
    && !Array.isArray(sourcePayload.calendarDiscovery) ? sourcePayload.calendarDiscovery as Record<string, unknown> : {}
  const calendarDeliveryStatus = ['not-configured', 'queued', 'sent', 'failed', 'cancelled'].includes(rawCalendarDeliveryStatus)
    ? rawCalendarDeliveryStatus as CrmMeeting['calendarDeliveryStatus']
    : null
  const rawMeetingMode = clean(sourcePayload.meetingMode)
  const meetingMode = ['google_meet', 'in_person', 'custom_link', 'unspecified'].includes(rawMeetingMode)
    ? rawMeetingMode as CrmMeeting['meetingMode']
    : 'google_meet'
  const relatedContacts = contacts.length > 0 ? contacts : row.contact_id ? [{
    id: String(row.contact_id), referenceCode: clean(row.contact_reference_code),
    fullName: clean(row.contact_name), email: clean(row.contact_email),
    phoneWork: clean(row.contact_phone_work), phoneMobile: clean(row.contact_phone_mobile),
    jobTitle: clean(row.contact_job_title), isPrimary: true,
  }] : []
  const primaryContact = relatedContacts.find((contact) => contact.id === row.contact_id) || relatedContacts[0]
  return {
    id: String(row.id), referenceCode: clean(row.reference_code), shortUrl: crmReferenceShortUrl(row.reference_code),
    pipelineId: String(row.pipeline_id), organizationId: nullable(row.organization_id), organizationName: clean(row.organization_name),
    contactId: primaryContact?.id || nullable(row.contact_id), contactName: primaryContact?.fullName || clean(row.contact_name),
    contactIds: relatedContacts.map((contact) => contact.id), contacts: relatedContacts, leadId: nullable(row.lead_id),
    leadName: clean(row.lead_name), opportunityId: nullable(row.opportunity_id), opportunityName: clean(row.opportunity_name),
    suiteCrmId: nullable(row.suitecrm_id), sourceKey: String(row.source_key), subject: clean(row.subject),
    description: clean(row.description), startsAt: String(row.starts_at), endsAt: String(row.ends_at),
    timezone: clean(row.timezone), location: clean(row.location), attendeeEmails: Array.isArray(row.attendee_emails)
      ? row.attendee_emails.map(clean).filter(Boolean) : [],
    status: row.status as CrmMeeting['status'], provider: clean(row.provider), externalEventId: nullable(row.external_event_id),
    externalEventUrl: nullable(row.external_event_url), joinUrl: nullable(row.join_url),
    calendarDeliveryStatus, calendarDeliveryError: nullable(sourcePayload.calendarDeliveryError),
    calendarImported: sourcePayload.source === 'google_calendar_discovery'
      && row.provider === 'google-calendar' && Boolean(clean(discovery.sourceId))
      && Boolean(clean(row.external_event_id)) && discovery.eventId === row.external_event_id,
    recurringEventId: nullable(discovery.recurringEventId),
    calendarOwnerEmail: nullable(sourcePayload.calendarOwnerEmail),
    calendarConnectionId: nullable(sourcePayload.calendarConnectionId),
    calendarOrganizerEmail: nullable(sourcePayload.calendarOrganizerEmail), calendarId: nullable(sourcePayload.calendarId), meetingMode,
    customJoinUrl: nullable(sourcePayload.customJoinUrl),
    syncStatus: row.sync_status as CrmMeeting['syncStatus'], syncError: nullable(row.sync_error), updatedAt: String(row.updated_at),
  }
}

async function hydrateMeetingRows(
  rows: Record<string, unknown>[],
  pipelineId: string,
  runQuery: (text: string, values: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>,
) {
  if (rows.length === 0) return []
  const result = await runQuery(
    `SELECT selected.meeting_id::text, contact.id::text, contact.reference_code, contact.full_name,
       contact.email, contact.phone_work, contact.phone_mobile, contact.job_title,
       (contact.id = meeting.contact_id) AS is_primary
     FROM crm_meeting_contacts selected
     JOIN crm_meetings meeting
       ON meeting.pipeline_id = selected.pipeline_id AND meeting.id = selected.meeting_id
     JOIN crm_contacts contact
       ON contact.pipeline_id = selected.pipeline_id AND contact.id = selected.contact_id
     WHERE selected.pipeline_id = $1::uuid AND selected.meeting_id = ANY($2::uuid[])
     UNION ALL
     SELECT meeting.id::text, contact.id::text, contact.reference_code, contact.full_name,
       contact.email, contact.phone_work, contact.phone_mobile, contact.job_title, true
     FROM crm_meetings meeting
     JOIN crm_contacts contact
       ON contact.pipeline_id = meeting.pipeline_id AND contact.id = meeting.contact_id
     WHERE meeting.pipeline_id = $1::uuid AND meeting.id = ANY($2::uuid[])
       AND NOT EXISTS (
         SELECT 1 FROM crm_meeting_contacts selected
         WHERE selected.pipeline_id = meeting.pipeline_id AND selected.meeting_id = meeting.id
           AND selected.contact_id = contact.id
       )
     ORDER BY meeting_id, is_primary DESC, full_name, id`,
    [pipelineId, rows.map((row) => String(row.id))],
  )
  const byMeeting = new Map<string, CrmOpportunity['contacts']>()
  for (const contact of result.rows) {
    const contacts = byMeeting.get(String(contact.meeting_id)) || []
    contacts.push({
      id: String(contact.id), referenceCode: clean(contact.reference_code), fullName: clean(contact.full_name),
      email: clean(contact.email), phoneWork: clean(contact.phone_work), phoneMobile: clean(contact.phone_mobile),
      jobTitle: clean(contact.job_title), isPrimary: contact.is_primary === true,
    })
    byMeeting.set(String(contact.meeting_id), contacts)
  }
  return rows.map((row) => meetingFromRow(row, byMeeting.get(String(row.id)) || []))
}

function campaignFromRow(row: Record<string, unknown>): CrmCampaign {
  return {
    id: String(row.id), referenceCode: clean(row.reference_code), shortUrl: crmReferenceShortUrl(row.reference_code),
    pipelineId: String(row.pipeline_id), suiteCrmId: nullable(row.suitecrm_id), sourceKey: String(row.source_key),
    name: clean(row.name), campaignType: (row.campaign_type || 'email') as CrmCampaign['campaignType'],
    status: row.status as CrmCampaign['status'], startDate: crmDateOnly(row.start_date),
    endDate: crmDateOnly(row.end_date), subjectTemplate: clean(row.subject_template),
    bodyTemplate: clean(row.body_template), senderEmail: clean(row.sender_email), description: clean(row.description),
    recipientCount: finite(row.recipient_count), sentCount: finite(row.sent_count), failedCount: finite(row.failed_count),
    syncStatus: row.sync_status as CrmCampaign['syncStatus'], syncError: nullable(row.sync_error), updatedAt: String(row.updated_at),
  }
}

function campaignRecipientFromRow(row: Record<string, unknown>): CrmCampaignRecipient {
  return {
    id: String(row.id), campaignId: String(row.campaign_id), contactId: nullable(row.contact_id),
    leadId: nullable(row.lead_id), referenceCode: clean(row.reference_code), name: clean(row.record_name),
    email: clean(row.email), status: row.status as CrmCampaignRecipient['status'],
    sentAt: row.sent_at ? String(row.sent_at) : null, lastError: nullable(row.last_error),
    updatedAt: String(row.updated_at),
  }
}

export async function listCrmRecordsInPostgres(input: {
  pipelineId: string
  entity: CrmEntity
  query?: string
  limit?: number
  needsReview?: boolean
  relatedEntity?: Exclude<CrmEntity, 'interactions' | 'products'>
  relatedId?: string
}): Promise<CrmRecord[]> {
  const search = clean(input.query).slice(0, 200)
  const limit = Math.max(1, Math.min(Math.trunc(Number(input.limit) || 250), 1000))
  if (input.entity === 'organizations') {
    const result = await query<Record<string, unknown>>(
      `SELECT organization.*, parent.name AS parent_organization_name
       FROM crm_organizations organization
       LEFT JOIN crm_organizations parent ON parent.id = organization.parent_organization_id
       WHERE organization.pipeline_id = $1::uuid
         AND ${activeCrmRecordSql('organization')}
         AND ($2 = '' OR organization.reference_code ILIKE '%' || $2 || '%'
           OR organization.name ILIKE '%' || $2 || '%'
           OR organization.account_type ILIKE '%' || $2 || '%'
           OR parent.name ILIKE '%' || $2 || '%')
       ORDER BY
         CASE organization.relationship_type WHEN 'workspace_root' THEN 0 WHEN 'workspace_member' THEN 1 ELSE 2 END,
         organization.name, organization.id
       LIMIT $3`,
      [input.pipelineId, search, limit],
    )
    return result.rows.map(organizationFromRow)
  }
  if (input.entity === 'contacts') {
    const result = await query<Record<string, unknown>>(
      `SELECT contact.*, organization.name AS organization_name
       FROM crm_contacts contact LEFT JOIN crm_organizations organization ON organization.id = contact.organization_id
       WHERE contact.pipeline_id = $1::uuid AND ${activeCrmRecordSql('contact')}
         AND ($2 = '' OR contact.reference_code ILIKE '%' || $2 || '%' OR contact.full_name ILIKE '%' || $2 || '%' OR contact.email ILIKE '%' || $2 || '%' OR organization.name ILIKE '%' || $2 || '%')
       ORDER BY contact.full_name, contact.id LIMIT $3`,
      [input.pipelineId, search, limit],
    )
    return result.rows.map(contactFromRow)
  }
  if (input.entity === 'products') {
    const result = await query<Record<string, unknown>>(
      `SELECT product.* FROM crm_products product
       WHERE product.pipeline_id = $1::uuid
         AND ${activeCrmRecordSql('product')}
         AND ($2 = '' OR product.reference_code ILIKE '%' || $2 || '%'
           OR EXISTS (
             SELECT 1
             FROM crm_product_identity_aliases product_identity
             JOIN crm_products alias_product
               ON alias_product.pipeline_id = product_identity.pipeline_id
              AND alias_product.id = product_identity.alias_product_id
             WHERE product_identity.pipeline_id = product.pipeline_id
               AND product_identity.canonical_product_id = product.id
               AND alias_product.reference_code ILIKE '%' || $2 || '%'
           )
           OR product.name ILIKE '%' || $2 || '%' OR product.sku ILIKE '%' || $2 || '%'
           OR product.product_type ILIKE '%' || $2 || '%' OR product.category ILIKE '%' || $2 || '%'
           OR product.url ILIKE '%' || $2 || '%')
       ORDER BY product.active DESC, lower(product.name),
         lower(COALESCE(product.sku, '')), product.id
       LIMIT $3`,
      [input.pipelineId, search, limit],
    )
    const products = result.rows.map(productFromRow)
    const salesChannelsByProduct =
      await readProductChannelStatesInPostgres({
        pipelineId: input.pipelineId,
        productIds: products.map((product) => product.id),
      })
    return products.map((product) => ({
      ...product,
      salesChannels: salesChannelsByProduct.get(product.id) || [],
    }))
  }
  if (input.entity === 'leads') {
    const result = await query<Record<string, unknown>>(
      `SELECT lead.*, organization.name AS organization_name,
         organization.reference_code AS organization_reference_code,
         converted_contact.reference_code AS converted_contact_reference_code,
         converted_contact.full_name AS converted_contact_name,
         converted_opportunity.reference_code AS converted_opportunity_reference_code,
         converted_opportunity.name AS converted_opportunity_name
       FROM crm_leads lead
       LEFT JOIN crm_organizations organization ON organization.id = lead.organization_id
       LEFT JOIN crm_contacts converted_contact
         ON converted_contact.pipeline_id = lead.pipeline_id
        AND converted_contact.id = lead.converted_contact_id
       LEFT JOIN crm_opportunities converted_opportunity
         ON converted_opportunity.pipeline_id = lead.pipeline_id
        AND converted_opportunity.id = lead.converted_opportunity_id
       WHERE lead.pipeline_id = $1::uuid
         AND ${activeCrmRecordSql('lead')}
         AND ($2 = '' OR lead.reference_code ILIKE '%' || $2 || '%' OR lead.full_name ILIKE '%' || $2 || '%'
           OR lead.email ILIKE '%' || $2 || '%' OR lead.company_name ILIKE '%' || $2 || '%'
           OR lead.status ILIKE '%' || $2 || '%' OR lead.lead_source ILIKE '%' || $2 || '%'
           OR lead.assigned_to ILIKE '%' || $2 || '%' OR lead.phone_work ILIKE '%' || $2 || '%'
           OR lead.phone_mobile ILIKE '%' || $2 || '%' OR organization.name ILIKE '%' || $2 || '%')
       ORDER BY lead.updated_at DESC, lead.id LIMIT $3`,
      [input.pipelineId, search, limit],
    )
    return result.rows.map(leadFromRow)
  }
  if (input.entity === 'opportunities') {
    const result = await query<Record<string, unknown>>(
      `SELECT opportunity.*, COALESCE(organization.name, opportunity.organization_name) AS organization_name
       FROM crm_opportunities opportunity
       LEFT JOIN crm_organizations organization
         ON organization.pipeline_id = opportunity.pipeline_id
        AND organization.id = opportunity.organization_id
       WHERE opportunity.pipeline_id = $1::uuid
         AND ($2 = '' OR opportunity.reference_code ILIKE '%' || $2 || '%'
           OR opportunity.name ILIKE '%' || $2 || '%'
           OR COALESCE(organization.name, opportunity.organization_name) ILIKE '%' || $2 || '%')
       ORDER BY opportunity.updated_at DESC, opportunity.id LIMIT $3`,
      [input.pipelineId, search, limit],
    )
    return hydrateOpportunityRowsWithPool(result.rows, input.pipelineId)
  }
  if (input.entity === 'meetings') {
    const result = await query<Record<string, unknown>>(
      `SELECT meeting.*, organization.name AS organization_name, contact.full_name AS contact_name,
         lead.full_name AS lead_name, opportunity.name AS opportunity_name
       FROM crm_meetings meeting
       LEFT JOIN crm_organizations organization ON organization.id = meeting.organization_id
       LEFT JOIN crm_contacts contact ON contact.id = meeting.contact_id
       LEFT JOIN crm_leads lead ON lead.id = meeting.lead_id
       LEFT JOIN crm_opportunities opportunity ON opportunity.id = meeting.opportunity_id
       WHERE meeting.pipeline_id = $1::uuid
         AND ($2 = '' OR meeting.reference_code ILIKE '%' || $2 || '%' OR meeting.subject ILIKE '%' || $2 || '%'
           OR organization.name ILIKE '%' || $2 || '%' OR contact.full_name ILIKE '%' || $2 || '%' OR lead.full_name ILIKE '%' || $2 || '%'
           OR EXISTS (
             SELECT 1 FROM crm_meeting_contacts selected
             JOIN crm_contacts related_contact
               ON related_contact.pipeline_id = selected.pipeline_id AND related_contact.id = selected.contact_id
             WHERE selected.pipeline_id = meeting.pipeline_id AND selected.meeting_id = meeting.id
               AND (related_contact.full_name ILIKE '%' || $2 || '%'
                 OR related_contact.email ILIKE '%' || $2 || '%'
                 OR related_contact.reference_code ILIKE '%' || $2 || '%')
           ))
       ORDER BY meeting.starts_at DESC, meeting.id LIMIT $3`,
      [input.pipelineId, search, limit],
    )
    return hydrateMeetingRows(result.rows, input.pipelineId, (text, values) => query<Record<string, unknown>>(text, values))
  }
  if (input.entity === 'campaigns') {
    const result = await query<Record<string, unknown>>(
      `SELECT campaign.* FROM crm_campaigns campaign
       WHERE campaign.pipeline_id = $1::uuid
         AND ${activeCrmRecordSql('campaign')}
         AND ($2 = '' OR campaign.reference_code ILIKE '%' || $2 || '%'
           OR campaign.name ILIKE '%' || $2 || '%' OR campaign.description ILIKE '%' || $2 || '%'
           OR campaign.status ILIKE '%' || $2 || '%' OR campaign.subject_template ILIKE '%' || $2 || '%'
           OR campaign.sender_email ILIKE '%' || $2 || '%')
       ORDER BY campaign.updated_at DESC, campaign.id LIMIT $3`,
      [input.pipelineId, search, limit],
    )
    return result.rows.map(campaignFromRow)
  }
  const result = await query<Record<string, unknown>>(
    `SELECT interaction.*,
       COALESCE(interaction.organization_id, contact.organization_id, lead.organization_id,
         opportunity.organization_id, meeting.organization_id) AS organization_id,
       organization.name AS organization_name, contact.full_name AS contact_name,
       contact.reference_code AS contact_reference_code, contact.email AS contact_email,
       contact.phone_work AS contact_phone_work, contact.phone_mobile AS contact_phone_mobile,
       contact.job_title AS contact_job_title,
       lead.full_name AS lead_name, opportunity.name AS opportunity_name,
       meeting.subject AS meeting_name, campaign.name AS campaign_name
     FROM crm_interactions interaction
     LEFT JOIN crm_contacts contact ON contact.id = interaction.contact_id
     LEFT JOIN crm_leads lead ON lead.id = interaction.lead_id
     LEFT JOIN crm_opportunities opportunity ON opportunity.id = interaction.opportunity_id
     LEFT JOIN crm_meetings meeting ON meeting.id = interaction.meeting_id
     LEFT JOIN crm_campaigns campaign ON campaign.id = interaction.campaign_id
     LEFT JOIN crm_organizations organization ON organization.id = COALESCE(
       interaction.organization_id, contact.organization_id, lead.organization_id,
       opportunity.organization_id, meeting.organization_id
     )
     WHERE interaction.pipeline_id = $1::uuid
       AND ${activeCrmRecordSql('interaction')}
       AND (NOT $3::boolean OR COALESCE(
       interaction.organization_id, contact.organization_id, lead.organization_id,
       opportunity.organization_id, meeting.organization_id
       ) IS NULL)
       AND ($5 = '' OR CASE $5
         WHEN 'organizations' THEN COALESCE(
           interaction.organization_id, contact.organization_id, lead.organization_id,
           opportunity.organization_id, meeting.organization_id
         ) = $6::uuid OR EXISTS (
           SELECT 1 FROM crm_interaction_organizations related_organization
           JOIN crm_organizations related_company
             ON related_company.pipeline_id = related_organization.pipeline_id
            AND related_company.id = related_organization.organization_id
           WHERE related_organization.pipeline_id = interaction.pipeline_id
             AND related_organization.interaction_id = interaction.id
             AND related_organization.organization_id = $6::uuid
             AND ${activeCrmRecordSql('related_company')}
         )
         WHEN 'contacts' THEN interaction.contact_id = $6::uuid OR EXISTS (
           SELECT 1 FROM crm_interaction_contacts relationship
           WHERE relationship.pipeline_id = interaction.pipeline_id
             AND relationship.interaction_id = interaction.id
             AND relationship.contact_id = $6::uuid
         )
         WHEN 'leads' THEN interaction.lead_id = $6::uuid
         WHEN 'opportunities' THEN interaction.opportunity_id = $6::uuid
         WHEN 'meetings' THEN interaction.meeting_id = $6::uuid
         WHEN 'campaigns' THEN interaction.campaign_id = $6::uuid
         ELSE false
       END)
       AND ($2 = '' OR interaction.reference_code ILIKE '%' || $2 || '%'
         OR interaction.subject ILIKE '%' || $2 || '%'
         OR interaction.description ILIKE '%' || $2 || '%'
         OR organization.name ILIKE '%' || $2 || '%' OR contact.full_name ILIKE '%' || $2 || '%'
         OR EXISTS (
           SELECT 1 FROM crm_interaction_organizations related_organization
           JOIN crm_organizations related_company
             ON related_company.pipeline_id = related_organization.pipeline_id
            AND related_company.id = related_organization.organization_id
           WHERE related_organization.pipeline_id = interaction.pipeline_id
             AND related_organization.interaction_id = interaction.id
             AND ${activeCrmRecordSql('related_company')}
             AND (related_company.name ILIKE '%' || $2 || '%'
               OR related_company.reference_code ILIKE '%' || $2 || '%')
         )
         OR EXISTS (
           SELECT 1
           FROM crm_interaction_contacts relationship
           JOIN crm_contacts related_contact
             ON related_contact.pipeline_id = relationship.pipeline_id
            AND related_contact.id = relationship.contact_id
           WHERE relationship.pipeline_id = interaction.pipeline_id
             AND relationship.interaction_id = interaction.id
             AND (related_contact.full_name ILIKE '%' || $2 || '%'
               OR related_contact.reference_code ILIKE '%' || $2 || '%'
               OR related_contact.email ILIKE '%' || $2 || '%')
         )
         OR lead.full_name ILIKE '%' || $2 || '%' OR opportunity.name ILIKE '%' || $2 || '%'
         OR meeting.subject ILIKE '%' || $2 || '%' OR campaign.name ILIKE '%' || $2 || '%'
         OR contact.reference_code ILIKE '%' || $2 || '%' OR lead.reference_code ILIKE '%' || $2 || '%'
         OR opportunity.reference_code ILIKE '%' || $2 || '%' OR meeting.reference_code ILIKE '%' || $2 || '%'
         OR campaign.reference_code ILIKE '%' || $2 || '%')
     ORDER BY interaction.occurred_at DESC NULLS LAST, interaction.updated_at DESC, interaction.id LIMIT $4`,
    [input.pipelineId, search, input.needsReview === true, limit, input.relatedEntity || '', input.relatedId || null],
  )
  return hydrateInteractionRowsWithPool(result.rows, input.pipelineId)
}

export async function listCrmCampaignRecipientsInPostgres(input: {
  pipelineId: string
  campaignId: string
  limit?: number
}): Promise<CrmCampaignRecipient[]> {
  const limit = Math.max(1, Math.min(Math.trunc(Number(input.limit) || 500), 500))
  const result = await query<Record<string, unknown>>(
    `SELECT recipient.id::text, recipient.campaign_id::text, recipient.contact_id::text,
       recipient.lead_id::text, recipient.email, recipient.status, recipient.sent_at,
       recipient.last_error, recipient.updated_at,
       COALESCE(contact.reference_code, lead.reference_code, '') AS reference_code,
       COALESCE(contact.full_name, lead.full_name, recipient.email) AS record_name
     FROM crm_campaign_recipients recipient
     JOIN crm_campaigns campaign
       ON campaign.pipeline_id = recipient.pipeline_id
      AND campaign.id = recipient.campaign_id
     LEFT JOIN crm_contacts contact
       ON contact.pipeline_id = recipient.pipeline_id
      AND contact.id = recipient.contact_id
     LEFT JOIN crm_leads lead
       ON lead.pipeline_id = recipient.pipeline_id
      AND lead.id = recipient.lead_id
     WHERE recipient.pipeline_id = $1::uuid
       AND recipient.campaign_id = $2::uuid
       AND ${activeCrmRecordSql('campaign')}
     ORDER BY recipient.updated_at DESC, recipient.email, recipient.id
     LIMIT $3`,
    [input.pipelineId, input.campaignId, limit],
  )
  return result.rows.map(campaignRecipientFromRow)
}

export async function readCrmOpportunityInPostgres(input: {
  pipelineId: string
  id: string
}): Promise<CrmOpportunity> {
  const result = await query<Record<string, unknown>>(
    `SELECT opportunity.*, COALESCE(organization.name, opportunity.organization_name) AS organization_name
     FROM crm_opportunities opportunity
     LEFT JOIN crm_organizations organization
       ON organization.pipeline_id = opportunity.pipeline_id
      AND organization.id = opportunity.organization_id
     WHERE opportunity.pipeline_id = $1::uuid AND opportunity.id = $2::uuid
     LIMIT 1`,
    [input.pipelineId, input.id],
  )
  const row = result.rows[0]
  if (!row) throw new Error('Opportunity not found')
  return (await hydrateOpportunityRowsWithPool([row], input.pipelineId))[0]
}

export async function appendCrmOpportunityCommentInPostgres(input: {
  pipelineId: string
  opportunityId: string
  sourceKey: string
  expectedUpdatedAt: string
  actorEmail: string
  actorName: string
  occurredAt: string
  comment: string
  commentLine: string
}): Promise<{ opportunity: CrmOpportunity; created: boolean; conflict: boolean }> {
  return withTransaction(async (client) => {
    await lockCrmNativeEmailAuthorityWithClient(client)
    const requestFingerprint = crmSourceHash({
      expectedUpdatedAt: input.expectedUpdatedAt,
      comment: input.comment,
      commentLine: input.commentLine,
    })
    const locked = await client.query<Record<string, unknown>>(
      `SELECT opportunity.*, organization.suitecrm_id AS organization_suitecrm_id
       FROM crm_opportunities opportunity
       LEFT JOIN crm_organizations organization ON organization.id = opportunity.organization_id
       WHERE opportunity.pipeline_id = $1::uuid AND opportunity.id = $2::uuid
       FOR UPDATE OF opportunity`,
      [input.pipelineId, input.opportunityId],
    )
    const row = locked.rows[0]
    if (!row) throw new Error('Opportunity not found')
    const [current] = await hydrateOpportunityRowsWithClient(client, [row], input.pipelineId)

    const existing = await client.query<{ request_fingerprint: string | null }>(
      `SELECT source_payload->>'requestFingerprint' AS request_fingerprint
       FROM crm_interactions
       WHERE pipeline_id = $1::uuid AND source_key = $2
       LIMIT 1`,
      [input.pipelineId, input.sourceKey],
    )
    if (existing.rows[0]) {
      if (
        existing.rows[0].request_fingerprint
        && existing.rows[0].request_fingerprint !== requestFingerprint
      ) {
        throw new Error('Idempotency-Key was already used with a different opportunity comment')
      }
      return { opportunity: current, created: false, conflict: false }
    }
    if (current.updatedAt !== input.expectedUpdatedAt) {
      return { opportunity: current, created: false, conflict: true }
    }

    const notes = current.notes ? `${current.notes}\n${input.commentLine}` : input.commentLine
    await stageCrmRecordWithClient(client, {
      entity: 'opportunities',
      pipelineId: input.pipelineId,
      localId: current.id,
      sourceKey: current.sourceKey,
      sourcePayload: { source: 'clawpilot-pipeline' },
      actorEmail: input.actorEmail,
      fields: {
        organizationId: current.organizationId,
        organizationSuiteCrmId: nullable(row.organization_suitecrm_id),
        contactIds: current.contactIds,
        productIds: current.productIds,
        ownerContactId: current.ownerContactId,
        name: current.name,
        organization: current.organization,
        priority: current.priority,
        owner: current.owner,
        status: current.status,
        stage: current.stage,
        lossReason: current.lossReason,
        source: current.source,
        value: current.value,
        probability: current.probability,
        expectedClose: current.expectedClose || null,
        notes,
      },
    })
    await stageCrmRecordWithClient(client, {
      entity: 'interactions',
      pipelineId: input.pipelineId,
      sourceKey: input.sourceKey,
      sourcePayload: {
        source: 'clawpilot-pipeline-comment',
        opportunityId: current.id,
        requestFingerprint,
      },
      actorEmail: input.actorEmail,
      fields: {
        organizationId: current.organizationId,
        opportunityId: current.id,
        parentSuiteCrmId: current.suiteCrmId,
        parentSuiteCrmType: 'Opportunities',
        interactionType: 'Note',
        subject: `Note: ${current.name}`,
        agentEmail: input.actorEmail,
        agentName: input.actorName,
        occurredAt: input.occurredAt,
        description: input.comment,
        direction: 'internal',
      },
    })

    const updated = await client.query<Record<string, unknown>>(
      `SELECT * FROM crm_opportunities
       WHERE pipeline_id = $1::uuid AND id = $2::uuid
       LIMIT 1`,
      [input.pipelineId, input.opportunityId],
    )
    const [opportunity] = await hydrateOpportunityRowsWithClient(client, updated.rows, input.pipelineId)
    return { opportunity, created: true, conflict: false }
  })
}

export type PipelineCatalogPerson = {
  id: string
  referenceCode: string
  displayName: string
  email: string
  jobTitle: string
  source: 'app_user' | 'external'
  appAccess: boolean
  status: string
  active: boolean
}

type PipelineCatalogOrganization = {
  pipelineId: string
  workspaceOrganizationId: string
  crmOrganizationId: string
  crmOrganizationSuiteCrmId: string
}

async function requirePipelineCatalogOrganization(input: {
  pipelineId: string
  actorEmail: string
  reconcile?: boolean
}): Promise<PipelineCatalogOrganization> {
  const result = await query<{
    pipeline_id: string
    workspace_organization_id: string | null
    crm_organization_id: string | null
    crm_organization_suitecrm_id: string | null
  }>(
    `SELECT pipeline.id::text AS pipeline_id,
       pipeline.workspace_organization_id::text AS workspace_organization_id,
       organization.id::text AS crm_organization_id,
       organization.suitecrm_id AS crm_organization_suitecrm_id
     FROM pipeline_spaces pipeline
     LEFT JOIN crm_organizations organization
       ON organization.pipeline_id = pipeline.id
      AND organization.workspace_organization_id = pipeline.workspace_organization_id
     WHERE pipeline.id = $1::uuid
     LIMIT 1`,
    [input.pipelineId],
  )
  const current = result.rows[0]
  if (!current) throw new Error('Pipeline was not found')
  if (
    current.workspace_organization_id
    && current.crm_organization_id
    && current.crm_organization_suitecrm_id
  ) {
    return {
      pipelineId: current.pipeline_id,
      workspaceOrganizationId: current.workspace_organization_id,
      crmOrganizationId: current.crm_organization_id,
      crmOrganizationSuiteCrmId: current.crm_organization_suitecrm_id,
    }
  }

  if (input.reconcile === false) {
    throw new Error('Pipeline setup is not initialized; an editor must open setup first')
  }

  const hierarchy = await ensurePipelineCrmHierarchy(input)
  const refreshed = await query<{ workspace_organization_id: string }>(
    `SELECT workspace_organization_id::text
     FROM pipeline_spaces
     WHERE id = $1::uuid AND workspace_organization_id IS NOT NULL
     LIMIT 1`,
    [input.pipelineId],
  )
  const workspaceOrganizationId = refreshed.rows[0]?.workspace_organization_id
  const organization = hierarchy.lineage.find((candidate) => (
    candidate.workspaceOrganizationId === workspaceOrganizationId
  ))
  if (!workspaceOrganizationId || !organization) throw new Error('Pipeline organization account was not found')
  return {
    pipelineId: input.pipelineId,
    workspaceOrganizationId,
    crmOrganizationId: organization.id,
    crmOrganizationSuiteCrmId: organization.suiteCrmId,
  }
}

async function ensurePipelineCatalogAppUserContacts(
  context: PipelineCatalogOrganization,
  actorEmail: string,
) {
  await withTransaction(async (client) => {
    await lockCrmMutation(client, `pipeline-catalog-people:${context.pipelineId}`)
    const users = await client.query<{
      email: string
      contact_reference_code: string
      display_name: string | null
      job_title: string | null
      timezone: string | null
      locale: string | null
      contact_id: string | null
    }>(
      `SELECT app_user.email, app_user.contact_reference_code, app_user.display_name, app_user.job_title,
         app_user.timezone, app_user.locale, contact.id::text AS contact_id
       FROM app_users app_user
       JOIN app_user_organization_memberships membership
         ON membership.user_email = app_user.email
        AND membership.organization_id = $2::uuid
        AND membership.status = 'active'
       LEFT JOIN crm_contacts contact
         ON contact.pipeline_id = $1::uuid
        AND contact.app_user_email = app_user.email
       WHERE app_user.status = 'active'
       ORDER BY app_user.email`,
      [context.pipelineId, context.workspaceOrganizationId],
    )
    for (const user of users.rows) {
      if (user.contact_id) continue
      const displayName = clean(user.display_name) || user.email.split('@')[0]
      await stageCrmRecordWithClient(client, {
        entity: 'contacts',
        pipelineId: context.pipelineId,
        sourceKey: `profile:${user.email}`,
        actorEmail,
        sourcePayload: {
          source: 'clawpilot_profile',
          userEmail: user.email,
          workspaceOrganizationId: context.workspaceOrganizationId,
          timezone: clean(user.timezone) || 'America/New_York',
          locale: clean(user.locale) || 'en-US',
        },
        fields: {
          organizationId: context.crmOrganizationId,
          organizationSuiteCrmId: context.crmOrganizationSuiteCrmId,
          appUserEmail: user.email,
          appUserContactReferenceCode: user.contact_reference_code,
          fullName: displayName,
          email: user.email,
          jobTitle: clean(user.job_title),
          contactType: 'ClawPilot user',
          description: 'Managed from the ClawPilot user profile.',
        },
      })
    }
  })
}

async function ensurePipelineCatalogProducts(
  context: PipelineCatalogOrganization,
  actorEmail: string,
) {
  return withTransaction(async (client) => {
    let productsChanged = false
    await lockCrmMutation(client, `pipeline-catalog-products:${context.pipelineId}`)
    const preference = await client.query<{ currency_code: string | null }>(
      `SELECT currency_code
       FROM workspace_organization_preferences
       WHERE organization_id = $1::uuid
       LIMIT 1`,
      [context.workspaceOrganizationId],
    )
    const organizationCurrencyCode = normalizeCurrencyCode(
      preference.rows[0]?.currency_code,
      DEFAULT_WORKSPACE_CURRENCY_CODE,
    )
    const state = await client.query<{ catalog: unknown }>(
      `SELECT COALESCE(dropdowns.catalog, setting.value) AS catalog
       FROM pipeline_spaces pipeline
       LEFT JOIN pipeline_dropdown_catalogs dropdowns ON dropdowns.pipeline_id = pipeline.id
       LEFT JOIN app_settings setting
         ON setting.key = 'pipeline.dropdowns.current:' || pipeline.id::text
       WHERE pipeline.id = $1::uuid
       LIMIT 1`,
      [context.pipelineId],
    )
    const opportunities = await client.query<{ id: string; name: string }>(
      `SELECT id::text, name
       FROM crm_opportunities
       WHERE pipeline_id = $1::uuid
       ORDER BY created_at, id`,
      [context.pipelineId],
    )
    const existing = await client.query<{ name: string }>(
      `SELECT name FROM crm_products WHERE pipeline_id = $1::uuid ORDER BY id`,
      [context.pipelineId],
    )
    const normalizedNames = new Set(existing.rows.map((row) => clean(row.name).toLowerCase().replace(/\s+/g, ' ')))
    const candidates: Array<{ name: string; origin: 'dropdown' | 'opportunity' }> = []
    const catalog = state.rows[0]?.catalog && typeof state.rows[0].catalog === 'object'
      ? state.rows[0].catalog as Record<string, unknown>
      : {}
    const dropdowns = catalog.dropdowns && typeof catalog.dropdowns === 'object'
      ? catalog.dropdowns as Record<string, unknown>
      : {}
    for (const key of ['product', 'products']) {
      const options = Array.isArray(dropdowns[key]) ? dropdowns[key] as Array<Record<string, unknown>> : []
      for (const option of [...options].sort((left, right) => finite(left.sort_order) - finite(right.sort_order))) {
        if (option.active === false) continue
        for (const name of splitPipelineProductNames(clean(option.label) || clean(option.value))) {
          candidates.push({ name, origin: 'dropdown' })
        }
      }
    }
    for (const opportunity of opportunities.rows) {
      for (const name of splitPipelineProductNames(opportunity.name)) {
        candidates.push({ name, origin: 'opportunity' })
      }
    }

    for (const candidate of candidates) {
      if (!candidate.name || candidate.name.length > 250) continue
      const normalized = candidate.name.toLowerCase().replace(/\s+/g, ' ')
      if (normalizedNames.has(normalized)) continue
      const suffix = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 32)
      await stageCrmRecordWithClient(client, {
        entity: 'products',
        pipelineId: context.pipelineId,
        sourceKey: `pipeline-catalog-bootstrap:${suffix}`,
        actorEmail,
        sourcePayload: {
          source: 'clawpilot_pipeline_catalog_bootstrap',
          origin: candidate.origin,
          workspaceOrganizationId: context.workspaceOrganizationId,
        },
        fields: {
          name: candidate.name,
          status: 'Active',
          currency: organizationCurrencyCode,
          active: true,
        },
      })
      normalizedNames.add(normalized)
      productsChanged = true
    }

    const products = await client.query<{ id: string; name: string }>(
      `SELECT id::text, name FROM crm_products WHERE pipeline_id = $1::uuid ORDER BY id`,
      [context.pipelineId],
    )
    const productsByName = new Map<string, string[]>()
    for (const product of products.rows) {
      const normalized = clean(product.name).toLowerCase().replace(/\s+/g, ' ')
      const ids = productsByName.get(normalized) || []
      ids.push(product.id)
      productsByName.set(normalized, ids)
    }
    const relationships = await client.query<{
      opportunity_id: string
      product_id: string
      sort_order: number
    }>(
      `SELECT opportunity_id::text, product_id::text, sort_order
       FROM crm_opportunity_products
       WHERE pipeline_id = $1::uuid
       ORDER BY opportunity_id, sort_order, product_id`,
      [context.pipelineId],
    )
    const relationshipsByOpportunity = new Map<string, { productIds: Set<string>; nextSortOrder: number }>()
    for (const relationship of relationships.rows) {
      const state = relationshipsByOpportunity.get(relationship.opportunity_id) || {
        productIds: new Set<string>(),
        nextSortOrder: 0,
      }
      state.productIds.add(relationship.product_id)
      state.nextSortOrder = Math.max(state.nextSortOrder, Number(relationship.sort_order) + 1)
      relationshipsByOpportunity.set(relationship.opportunity_id, state)
    }
    const changedOpportunityIds: string[] = []
    for (const opportunity of opportunities.rows) {
      const state = relationshipsByOpportunity.get(opportunity.id) || {
        productIds: new Set<string>(),
        nextSortOrder: 0,
      }
      let changed = false
      for (const legacyName of clean(opportunity.name).split(',')) {
        const normalized = clean(legacyName).toLowerCase().replace(/\s+/g, ' ')
        const matches = productsByName.get(normalized) || []
        if (matches.length !== 1 || state.productIds.has(matches[0])) continue
        const inserted = await client.query(
          `INSERT INTO crm_opportunity_products (
             pipeline_id, opportunity_id, product_id, sort_order, created_by, updated_at
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, now())
           ON CONFLICT (opportunity_id, product_id) DO NOTHING
           RETURNING product_id`,
          [context.pipelineId, opportunity.id, matches[0], state.nextSortOrder, actorEmail],
        )
        if (!inserted.rowCount) continue
        state.productIds.add(matches[0])
        state.nextSortOrder += 1
        changed = true
      }
      relationshipsByOpportunity.set(opportunity.id, state)
      if (changed) changedOpportunityIds.push(opportunity.id)
    }
    for (const opportunityId of changedOpportunityIds) {
      const result = await client.query<Record<string, unknown>>(
        `SELECT opportunity.*, organization.suitecrm_id AS organization_suitecrm_id
         FROM crm_opportunities opportunity
         LEFT JOIN crm_organizations organization
           ON organization.pipeline_id = opportunity.pipeline_id
          AND organization.id = opportunity.organization_id
         WHERE opportunity.pipeline_id = $1::uuid AND opportunity.id = $2::uuid
         LIMIT 1`,
        [context.pipelineId, opportunityId],
      )
      const row = result.rows[0]
      if (!row) continue
      const [opportunity] = await hydrateOpportunityRowsWithClient(client, [row], context.pipelineId)
      const sourcePayload = row.source_payload && typeof row.source_payload === 'object'
        ? row.source_payload as Record<string, unknown>
        : {}
      await stageCrmRecordWithClient(client, {
        entity: 'opportunities',
        pipelineId: context.pipelineId,
        localId: opportunity.id,
        sourceKey: opportunity.sourceKey,
        sourceSheetId: nullable(row.source_sheet_id),
        sourceRowNumber: row.source_row_number === null ? null : Number(row.source_row_number),
        sourcePayload,
        actorEmail,
        fields: {
          organizationId: opportunity.organizationId,
          organizationSuiteCrmId: nullable(row.organization_suitecrm_id),
          contactIds: opportunity.contactIds,
          productIds: opportunity.productIds,
          ownerContactId: opportunity.ownerContactId,
          priority: opportunity.priority,
          name: opportunity.name,
          owner: opportunity.owner,
          organization: opportunity.organization,
          status: opportunity.status,
          stage: opportunity.stage,
          lossReason: opportunity.lossReason,
          source: opportunity.source,
          value: opportunity.value,
          probability: opportunity.probability,
          expectedClose: opportunity.expectedClose || null,
          notes: opportunity.notes,
        },
      })
    }
    return { productsChanged, opportunitiesChanged: changedOpportunityIds.length > 0 }
  })
}

async function readPipelineCatalogPeople(
  context: PipelineCatalogOrganization,
): Promise<PipelineCatalogPerson[]> {
  const result = await query<{
    id: string
    reference_code: string
    display_name: string
    email: string
    job_title: string
    source: 'app_user' | 'external'
    app_access: boolean
    status: string
    active: boolean
  }>(
    `SELECT contact.id::text, contact.reference_code,
       COALESCE(NULLIF(app_user.display_name, ''), app_user.email) AS display_name,
       app_user.email, COALESCE(app_user.job_title, '') AS job_title,
       'app_user'::text AS source, true AS app_access, app_user.status,
       (app_user.status = 'active') AS active
     FROM app_users app_user
     JOIN app_user_organization_memberships membership
       ON membership.user_email = app_user.email
      AND membership.organization_id = $2::uuid
      AND membership.status = 'active'
     JOIN crm_contacts contact
       ON contact.pipeline_id = $1::uuid
      AND contact.app_user_email = app_user.email
     WHERE app_user.status = 'active'
       AND app_user.crm_user_enabled = true
       AND app_user.reference_code IS NOT NULL
     UNION ALL
     SELECT contact.id::text, contact.reference_code, contact.full_name,
       COALESCE(contact.email, ''), COALESCE(contact.job_title, ''),
       'external'::text, false,
       COALESCE(NULLIF(contact.source_payload->>'status', ''), 'Active'),
       lower(COALESCE(contact.source_payload->>'active', 'true')) NOT IN ('false', '0', 'no', 'inactive')
     FROM crm_contacts contact
     WHERE contact.pipeline_id = $1::uuid
       AND contact.organization_id = $3::uuid
       AND contact.pipeline_user = true
       AND contact.app_user_email IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM app_users app_user WHERE app_user.email = lower(COALESCE(contact.email, ''))
       )
     ORDER BY source, display_name, email, id`,
    [context.pipelineId, context.workspaceOrganizationId, context.crmOrganizationId],
  )
  return result.rows.map((row) => ({
    id: row.id,
    referenceCode: row.reference_code,
    displayName: row.display_name,
    email: row.email,
    jobTitle: row.job_title,
    source: row.source,
    appAccess: row.app_access,
    status: row.status,
    active: row.active,
  }))
}

export async function readPipelineCatalogInPostgres(input: {
  pipelineId: string
  actorEmail: string
  reconcile?: boolean
}): Promise<{ people: PipelineCatalogPerson[]; products: CrmProduct[] }> {
  const context = await requirePipelineCatalogOrganization(input)
  if (input.reconcile !== false) {
    await ensurePipelineCatalogAppUserContacts(context, input.actorEmail)
    await ensurePipelineCatalogProducts(context, input.actorEmail)
  }
  const [people, products] = await Promise.all([
    readPipelineCatalogPeople(context),
    listCrmRecordsInPostgres({ pipelineId: input.pipelineId, entity: 'products', limit: 1000 }) as Promise<CrmProduct[]>,
  ])
  const packagingProfiles = await readProductPackagingProfilesInPostgres({
    organizationId: context.workspaceOrganizationId,
    pipelineId: context.pipelineId,
    productIds: products.map((product) => product.id),
  })
  const packagingByProductId = new Map(
    packagingProfiles
      .filter((profile) => profile.isDefault)
      .map((profile) => [profile.productId, profile]),
  )
  const productsWithPackaging = products.map((product) => ({
    ...product,
    packaging: packagingByProductId.get(product.id) || null,
  }))
  if (input.reconcile !== false) {
    await syncPipelineProductDropdownCatalogInPostgres({
      pipelineId: input.pipelineId,
      actorEmail: input.actorEmail,
      ownerNames: people.filter((person) => person.active).map((person) => person.displayName),
    })
  }
  return { people, products: productsWithPackaging }
}

export async function upsertPipelineCatalogPersonInPostgres(input: {
  pipelineId: string
  actorEmail: string
  id?: string | null
  fullName: string
  email?: string
  jobTitle?: string
  active?: boolean
  deferDropdownSync?: boolean
}) {
  const context = await requirePipelineCatalogOrganization(input)
  const person = await withTransaction(async (client) => {
    await lockCrmMutation(client, `pipeline-catalog-people:${context.pipelineId}`)
    const email = clean(input.email).toLowerCase()
    if (email) {
      const appUser = await client.query(
        `SELECT 1 FROM app_users WHERE email = $1 LIMIT 1`,
        [email],
      )
      if (appUser.rowCount) throw new Error('This email belongs to a ClawPilot app user and cannot be CRM-only')
    }
    const identityKey = contactIdentityKey({
      email,
      fullName: input.fullName,
      organizationId: context.crmOrganizationId,
    })
    const current = await client.query<Record<string, unknown>>(
      `SELECT *
       FROM crm_contacts
       WHERE pipeline_id = $1::uuid
         AND ($2::uuid IS NOT NULL AND id = $2::uuid OR $2::uuid IS NULL AND identity_key = $3)
       LIMIT 1
       FOR UPDATE`,
      [context.pipelineId, input.id || null, identityKey],
    )
    const row = current.rows[0]
    if (input.id && !row) throw new Error('Pipeline person was not found')
    if (row && (
      nullable(row.organization_id) !== context.crmOrganizationId
      || nullable(row.app_user_email)
    )) {
      throw new Error('Pipeline person is outside the selected organization')
    }
    const existingPayload = row?.source_payload && typeof row.source_payload === 'object'
      ? row.source_payload as Record<string, unknown>
      : {}
    const active = input.active !== false
    const staged = await stageCrmRecordWithClient(client, {
      entity: 'contacts',
      pipelineId: context.pipelineId,
      localId: row ? String(row.id) : null,
      sourceKey: row ? String(row.source_key) : `pipeline-catalog-person:${crypto.randomUUID()}`,
      actorEmail: input.actorEmail,
      sourcePayload: {
        ...existingPayload,
        source: 'clawpilot_pipeline_catalog',
        workspaceOrganizationId: context.workspaceOrganizationId,
        status: active ? 'Active' : 'Inactive',
        active,
      },
      fields: {
        organizationId: context.crmOrganizationId,
        organizationSuiteCrmId: context.crmOrganizationSuiteCrmId,
        fullName: clean(input.fullName),
        email,
        jobTitle: clean(input.jobTitle),
        contactType: 'Pipeline user',
        pipelineUser: true,
      },
    })
    return {
      id: staged.id,
      referenceCode: staged.referenceCode,
      displayName: clean(input.fullName),
      email,
      jobTitle: clean(input.jobTitle),
      source: 'external' as const,
      appAccess: false,
      status: active ? 'Active' : 'Inactive',
      active,
    }
  })
  if (!input.deferDropdownSync) {
    const people = await readPipelineCatalogPeople(context)
    await syncPipelineProductDropdownCatalogInPostgres({
      pipelineId: context.pipelineId,
      actorEmail: input.actorEmail,
      ownerNames: people.filter((item) => item.active).map((item) => item.displayName),
    })
  }
  return person
}

export async function upsertPipelineCatalogProductInPostgres(input: {
  pipelineId: string
  actorEmail: string
  id?: string | null
  defaultCurrencyCode?: string
  fields: StageProductInput['fields']
  packaging?: ProductPackagingProfileInput | null
  deferDropdownSync?: boolean
}) {
  const context = await requirePipelineCatalogOrganization(input)
  const product = await withTransaction(async (client) => {
    await lockCrmMutation(client, `pipeline-catalog-products:${context.pipelineId}`)
    const sku = clean(input.fields.sku)
    const name = clean(input.fields.name)
    const matches = await client.query<Record<string, unknown>>(
      `SELECT *
       FROM crm_products
       WHERE pipeline_id = $1::uuid
         AND (
           $2::uuid IS NOT NULL AND id = $2::uuid
           OR $2::uuid IS NULL AND NULLIF($3, '') IS NOT NULL AND lower(COALESCE(sku, '')) = lower($3)
           OR $2::uuid IS NULL AND lower(name) = lower($4)
         )
       ORDER BY id
       FOR UPDATE`,
      [context.pipelineId, input.id || null, sku, name],
    )
    if (matches.rows.length > 1) {
      throw new Error('Product name and SKU identify different existing products')
    }
    const row = matches.rows[0]
    if (input.id && !row) throw new Error('Pipeline product was not found')
    const requestedDefaultCurrency = clean(input.defaultCurrencyCode).toUpperCase()
      || DEFAULT_WORKSPACE_CURRENCY_CODE
    if (!isIso4217CurrencyCode(requestedDefaultCurrency)) {
      throw new Error('Pipeline product default currency must be a supported ISO 4217 code')
    }
    const currency = clean(input.fields.currency).toUpperCase()
      || clean(row?.currency).toUpperCase()
      || requestedDefaultCurrency
    if (!isIso4217CurrencyCode(currency)) {
      throw new Error('CRM product currency must be a supported ISO 4217 code')
    }
    const collision = await client.query(
      `SELECT 1
       FROM crm_products
       WHERE pipeline_id = $1::uuid
         AND id <> COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
         AND (
           lower(name) = lower($3)
           OR NULLIF($4, '') IS NOT NULL AND lower(COALESCE(sku, '')) = lower($4)
         )
       LIMIT 1`,
      [context.pipelineId, row ? String(row.id) : null, name, sku],
    )
    if (collision.rowCount) throw new Error('Product name and SKU must be unique within the pipeline')
    const existingPayload = row?.source_payload && typeof row.source_payload === 'object'
      ? row.source_payload as Record<string, unknown>
      : {}
    const staged = await stageCrmRecordWithClient(client, {
      entity: 'products',
      pipelineId: context.pipelineId,
      localId: row ? String(row.id) : null,
      sourceKey: row ? String(row.source_key) : `pipeline-catalog-product:${crypto.randomUUID()}`,
      actorEmail: input.actorEmail,
      sourcePayload: {
        ...existingPayload,
        source: 'clawpilot_pipeline_catalog',
        workspaceOrganizationId: context.workspaceOrganizationId,
      },
      fields: {
        ...input.fields,
        currency,
      },
    })
    const saved = await client.query<Record<string, unknown>>(
      `SELECT * FROM crm_products WHERE pipeline_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [context.pipelineId, staged.id],
    )
    const product = productFromRow(saved.rows[0])
    const packaging = input.packaging
      ? await upsertProductPackagingProfileWithClient(client, {
        organizationId: context.workspaceOrganizationId,
        pipelineId: context.pipelineId,
        productId: product.id,
        actorEmail: input.actorEmail,
        profile: input.packaging,
      })
      : (await readDefaultProductPackagingWithClient(client, {
        organizationId: context.workspaceOrganizationId,
        pipelineId: context.pipelineId,
        productIds: [product.id],
      })).get(product.id) || null
    return { ...product, packaging }
  })
  if (!input.deferDropdownSync) {
    await syncPipelineProductDropdownCatalogInPostgres({
      pipelineId: context.pipelineId,
      actorEmail: input.actorEmail,
    })
  }
  return product
}

export async function listCrmPipelineUsersInPostgres(pipelineId: string): Promise<Array<{
  referenceCode: string
  email: string
  displayName: string
  suiteCrmMapped: boolean
}>> {
  const result = await query<{
    reference_code: string
    email: string
    display_name: string | null
    suitecrm_user_id: string | null
  }>(
    `SELECT app_user.reference_code, app_user.email, app_user.display_name, app_user.suitecrm_user_id
     FROM app_users app_user
     JOIN pipeline_spaces pipeline ON pipeline.id = $1::uuid
     LEFT JOIN pipeline_space_members membership
       ON membership.pipeline_id = pipeline.id
      AND membership.user_email = app_user.email
     WHERE app_user.status = 'active'
       AND app_user.crm_user_enabled = true
       AND app_user.reference_code IS NOT NULL
       AND (pipeline.owner_email = app_user.email OR membership.user_email IS NOT NULL)
     ORDER BY COALESCE(app_user.display_name, app_user.email), app_user.email`,
    [pipelineId],
  )
  return result.rows.map((row) => ({
    referenceCode: row.reference_code,
    email: row.email,
    displayName: clean(row.display_name) || row.email,
    suiteCrmMapped: Boolean(row.suitecrm_user_id),
  }))
}

export const CRM_WORKBOOK_PROJECTION_DATA_ROW_CAPACITY = 19_996
export const CRM_WORKBOOK_PROJECTION_PAGE_SIZE = 500

export type CrmWorkbookProjectionCounts = {
  organizations: number
  contacts: number
  opportunities: number
  interactions: number
}

export type CrmWorkbookProjectionSnapshot = {
  organizations: CrmOrganization[]
  contacts: CrmContact[]
  opportunities: CrmOpportunity[]
  interactions: CrmInteraction[]
  counts: CrmWorkbookProjectionCounts
  dataRowCapacity: number
}

function exactProjectionCount(value: unknown, entity: keyof CrmWorkbookProjectionCounts): number {
  const count = Number(value)
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error(`CRM workbook projection returned an invalid ${entity} source count`)
  }
  return count
}

export function assertCrmWorkbookProjectionCountsWithinCapacity(
  counts: CrmWorkbookProjectionCounts,
  dataRowCapacity = CRM_WORKBOOK_PROJECTION_DATA_ROW_CAPACITY,
) {
  for (const entity of Object.keys(counts) as Array<keyof CrmWorkbookProjectionCounts>) {
    if (counts[entity] > dataRowCapacity) {
      throw new Error(
        `CRM workbook projection cannot safely write ${counts[entity]} ${entity}; `
        + `the managed worksheet capacity is ${dataRowCapacity} data rows`,
      )
    }
  }
}

async function readCrmWorkbookProjectionPages(
  client: PoolClient,
  input: {
    pipelineId: string
    entity: keyof CrmWorkbookProjectionCounts
    expectedCount: number
    sql: string
    map: (row: Record<string, unknown>) => CrmOrganization | CrmContact | CrmOpportunity | CrmInteraction
    hydrate?: (
      rows: Record<string, unknown>[],
      pipelineId: string,
    ) => Promise<Array<CrmOrganization | CrmContact | CrmOpportunity | CrmInteraction>>
  },
) {
  const records: Array<CrmOrganization | CrmContact | CrmOpportunity | CrmInteraction> = []
  const seenIds = new Set<string>()
  let cursor: string | null = null

  while (records.length < input.expectedCount) {
    const page: { rows: Record<string, unknown>[] } = await client.query<Record<string, unknown>>(
      input.sql,
      [input.pipelineId, cursor, CRM_WORKBOOK_PROJECTION_PAGE_SIZE],
    )
    if (page.rows.length === 0) break
    const nextCursor = String(page.rows[page.rows.length - 1]?.id || '')
    if (!nextCursor || nextCursor === cursor) {
      throw new Error(`CRM workbook projection ${input.entity} cursor did not advance`)
    }
    for (const row of page.rows) {
      const id = String(row.id || '')
      if (!id || seenIds.has(id)) {
        throw new Error(`CRM workbook projection ${input.entity} pagination returned a duplicate or missing id`)
      }
      seenIds.add(id)
    }
    const mapped = input.hydrate
      ? await input.hydrate(page.rows, input.pipelineId)
      : page.rows.map((row) => input.map(row))
    records.push(...mapped)
    if (records.length > input.expectedCount) {
      throw new Error(`CRM workbook projection ${input.entity} exceeded its preflight source count`)
    }
    cursor = nextCursor
  }

  if (records.length !== input.expectedCount) {
    throw new Error(
      `CRM workbook projection ${input.entity} source-count mismatch: `
      + `expected ${input.expectedCount}, read ${records.length}`,
    )
  }
  return records
}

/**
 * Read the four worksheet projections from one repeatable-read PostgreSQL snapshot.
 * Counts and worksheet capacity are validated before the caller mutates Google Sheets.
 */
export async function readCrmWorkbookProjectionSnapshotInPostgres(input: {
  pipelineId: string
}): Promise<CrmWorkbookProjectionSnapshot> {
  return withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const countResult = await client.query<Record<string, unknown>>(
      `SELECT
         EXISTS(SELECT 1 FROM pipeline_spaces WHERE id = $1::uuid) AS pipeline_exists,
         (SELECT count(*) FROM crm_organizations organization
          WHERE organization.pipeline_id = $1::uuid
            AND ${activeCrmRecordSql('organization')})::text AS organizations,
         (SELECT count(*) FROM crm_contacts contact
          WHERE contact.pipeline_id = $1::uuid AND ${activeCrmRecordSql('contact')})::text AS contacts,
         (SELECT count(*) FROM crm_opportunities opportunity
          WHERE opportunity.pipeline_id = $1::uuid)::text AS opportunities,
         (SELECT count(*) FROM crm_interactions interaction
          WHERE interaction.pipeline_id = $1::uuid
            AND ${activeCrmRecordSql('interaction')})::text AS interactions`,
      [input.pipelineId],
    )
    const countRow = countResult.rows[0]
    if (!countRow?.pipeline_exists) throw new Error('CRM workbook projection pipeline was not found')
    const counts: CrmWorkbookProjectionCounts = {
      organizations: exactProjectionCount(countRow.organizations, 'organizations'),
      contacts: exactProjectionCount(countRow.contacts, 'contacts'),
      opportunities: exactProjectionCount(countRow.opportunities, 'opportunities'),
      interactions: exactProjectionCount(countRow.interactions, 'interactions'),
    }
    assertCrmWorkbookProjectionCountsWithinCapacity(counts)

    const organizations = await readCrmWorkbookProjectionPages(client, {
      pipelineId: input.pipelineId,
      entity: 'organizations',
      expectedCount: counts.organizations,
      sql: `SELECT organization.*, parent.name AS parent_organization_name
        FROM crm_organizations organization
        LEFT JOIN crm_organizations parent
          ON parent.pipeline_id = organization.pipeline_id
         AND parent.id = organization.parent_organization_id
        WHERE organization.pipeline_id = $1::uuid
          AND ${activeCrmRecordSql('organization')}
          AND ($2::uuid IS NULL OR organization.id > $2::uuid)
        ORDER BY organization.id
        LIMIT $3`,
      map: organizationFromRow,
    }) as CrmOrganization[]
    const contacts = await readCrmWorkbookProjectionPages(client, {
      pipelineId: input.pipelineId,
      entity: 'contacts',
      expectedCount: counts.contacts,
      sql: `SELECT contact.*, organization.name AS organization_name
        FROM crm_contacts contact
        LEFT JOIN crm_organizations organization
          ON organization.pipeline_id = contact.pipeline_id
         AND organization.id = contact.organization_id
        WHERE contact.pipeline_id = $1::uuid
          AND ${activeCrmRecordSql('contact')}
          AND ($2::uuid IS NULL OR contact.id > $2::uuid)
        ORDER BY contact.id
        LIMIT $3`,
      map: contactFromRow,
    }) as CrmContact[]
    const opportunities = await readCrmWorkbookProjectionPages(client, {
      pipelineId: input.pipelineId,
      entity: 'opportunities',
      expectedCount: counts.opportunities,
      sql: `SELECT opportunity.*,
          COALESCE(organization.name, opportunity.organization_name) AS organization_name
        FROM crm_opportunities opportunity
        LEFT JOIN crm_organizations organization
          ON organization.pipeline_id = opportunity.pipeline_id
         AND organization.id = opportunity.organization_id
        WHERE opportunity.pipeline_id = $1::uuid
          AND ($2::uuid IS NULL OR opportunity.id > $2::uuid)
        ORDER BY opportunity.id
        LIMIT $3`,
      map: opportunityFromRow,
    }) as CrmOpportunity[]
    const interactions = await readCrmWorkbookProjectionPages(client, {
      pipelineId: input.pipelineId,
      entity: 'interactions',
      expectedCount: counts.interactions,
      sql: `SELECT interaction.*,
          COALESCE(interaction.organization_id, contact.organization_id, lead.organization_id,
            opportunity.organization_id, meeting.organization_id) AS organization_id,
          organization.name AS organization_name,
          contact.full_name AS contact_name,
          contact.reference_code AS contact_reference_code,
          contact.email AS contact_email,
          contact.phone_work AS contact_phone_work,
          contact.phone_mobile AS contact_phone_mobile,
          contact.job_title AS contact_job_title,
          lead.full_name AS lead_name,
          opportunity.name AS opportunity_name,
          meeting.subject AS meeting_name,
          campaign.name AS campaign_name
        FROM crm_interactions interaction
        LEFT JOIN crm_contacts contact
          ON contact.pipeline_id = interaction.pipeline_id
         AND contact.id = interaction.contact_id
        LEFT JOIN crm_leads lead
          ON lead.pipeline_id = interaction.pipeline_id
         AND lead.id = interaction.lead_id
        LEFT JOIN crm_opportunities opportunity
          ON opportunity.pipeline_id = interaction.pipeline_id
         AND opportunity.id = interaction.opportunity_id
        LEFT JOIN crm_meetings meeting
          ON meeting.pipeline_id = interaction.pipeline_id
         AND meeting.id = interaction.meeting_id
        LEFT JOIN crm_campaigns campaign
          ON campaign.pipeline_id = interaction.pipeline_id
         AND campaign.id = interaction.campaign_id
        LEFT JOIN crm_organizations organization
          ON organization.pipeline_id = interaction.pipeline_id
          AND organization.id = COALESCE(
           interaction.organization_id, contact.organization_id, lead.organization_id,
           opportunity.organization_id, meeting.organization_id
         )
        WHERE interaction.pipeline_id = $1::uuid
          AND ${activeCrmRecordSql('interaction')}
          AND ($2::uuid IS NULL OR interaction.id > $2::uuid)
        ORDER BY interaction.id
        LIMIT $3`,
      map: interactionFromRow,
      hydrate: (rows, pipelineId) => hydrateInteractionRowsWithClient(client, rows, pipelineId),
    }) as CrmInteraction[]

    return {
      organizations,
      contacts,
      opportunities,
      interactions,
      counts,
      dataRowCapacity: CRM_WORKBOOK_PROJECTION_DATA_ROW_CAPACITY,
    }
  })
}

export type CrmPipelineValueSnapshot = {
  totalOpportunities: number
  activeOpportunities: number
  activePipelineValue: number
  weightedPipelineValue: number
}

async function readCrmPipelineValueSnapshotWithClient(
  client: PoolClient,
  input: { pipelineId: string; organizationId?: string | null },
): Promise<CrmPipelineValueSnapshot> {
  const result = await client.query<Record<string, unknown>>(
    `WITH scope AS (
       SELECT pipeline.id
       FROM pipeline_spaces pipeline
       WHERE pipeline.id = $1::uuid
         AND ($2::uuid IS NULL OR pipeline.workspace_organization_id = $2::uuid)
     )
     SELECT
       (SELECT count(*) FROM scope)::text AS scope_count,
       count(opportunity.id)::text AS total_opportunities,
       count(opportunity.id) FILTER (
         WHERE lower(btrim(COALESCE(opportunity.status, '')))
           NOT IN ('won', 'lost', 'closed', 'abandoned')
       )::text AS active_opportunities,
       COALESCE(sum(COALESCE(opportunity.amount, 0)) FILTER (
         WHERE lower(btrim(COALESCE(opportunity.status, '')))
           NOT IN ('won', 'lost', 'closed', 'abandoned')
       ), 0)::text AS active_pipeline_value,
       COALESCE(sum(COALESCE(opportunity.amount, 0) * COALESCE(opportunity.probability, 0) / 100) FILTER (
         WHERE lower(btrim(COALESCE(opportunity.status, '')))
           NOT IN ('won', 'lost', 'closed', 'abandoned')
       ), 0)::text AS weighted_pipeline_value
     FROM scope
     LEFT JOIN crm_opportunities opportunity ON opportunity.pipeline_id = scope.id`,
    [input.pipelineId, input.organizationId || null],
  )
  if (!result.rows.length || finite(result.rows[0]?.scope_count) !== 1) {
    throw new Error('Pipeline value snapshot scope was not found')
  }
  const row = result.rows[0]
  return {
    totalOpportunities: finite(row.total_opportunities),
    activeOpportunities: finite(row.active_opportunities),
    activePipelineValue: finite(row.active_pipeline_value),
    weightedPipelineValue: finite(row.weighted_pipeline_value),
  }
}

export async function readCrmPipelineValueSnapshotFromPostgres(input: {
  pipelineId: string
  organizationId?: string | null
}): Promise<CrmPipelineValueSnapshot> {
  return withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    return readCrmPipelineValueSnapshotWithClient(client, input)
  })
}

export type CrmPipelineInteractionMonth = {
  month: string
  label: string
  total: number
  types: {
    directMail: number
    linkedIn: number
    email: number
    call: number
    inPerson: number
    note: number
    campaign: number
    other: number
  }
}

export type CrmPipelineActivityReport = {
  contactsAdded: number
  interactions: number
  opportunitiesCreated: number
  interactionsByMonth: CrmPipelineInteractionMonth[]
  snapshot: CrmPipelineReportingSnapshot
}

export type CrmPipelineReportingSnapshot = {
  totalContacts: number
  totalOpportunities: number
  activeOpportunities: number
  openOpportunities: number
  onHoldOpportunities: number
  highPriorityActiveOpportunities: number
  wonOpportunities: number
  lostOpportunities: number
  activePipelineValue: number
  weightedPipelineValue: number
  lifetimeWinRate: number
  opportunitiesByStage: Array<{ stage: string; count: number }>
  activeByStage: Array<{ label: string; count: number; value: number; weighted: number }>
  activeByCloseQuarter: Array<{ label: string; count: number; value: number; weighted: number }>
  attention: {
    total: number
    lifecycleConflicts: number
    overdue: number
    missingCloseDate: number
    invalidProbability: number
  }
  forecast: {
    months: Array<{
      month: string
      potential: number
      weighted: number
      stages: Array<{ stage: string; value: number }>
    }>
    outsideOrUnscheduledPotential: number
    outsideOrUnscheduledWeighted: number
  }
}

function crmPipelineReportingMonthLabel(value: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(value)
  if (!match) return value
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1, 12))
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date)
}

/**
 * Read period activity for one pipeline inside its owning workspace organization.
 * All persisted timestamps use an inclusive start and exclusive end boundary.
 */
export async function readCrmPipelineActivityReportFromPostgres(input: {
  pipelineId: string
  organizationId: string
  startAt: string
  endAtExclusive: string
  timeZone: string
  snapshotDate: string
  interactionScope?: 'sales' | 'all'
}): Promise<CrmPipelineActivityReport> {
  const interactionScope = input.interactionScope ?? 'sales'
  if (!['sales', 'all'].includes(interactionScope)) throw new Error('Invalid pipeline interaction scope')
  type ReportRow = {
    contacts_added: string
    interactions: string
    opportunities_created: string
    month: string
    total: string
    direct_mail: string
    linked_in: string
    email: string
    call: string
    in_person: string
    note: string
    campaign: string
    other: string
    total_contacts: string
    open_opportunities: string
    on_hold_opportunities: string
    high_priority_active_opportunities: string
    won_opportunities: string
    lost_opportunities: string
    opportunity_stage_counts: string
    active_by_stage: string
    active_by_close_quarter: string
    attention_total: string
    attention_lifecycle_conflicts: string
    attention_overdue: string
    attention_missing_close_date: string
    attention_invalid_probability: string
    forecast_months: string
    outside_or_unscheduled_potential: string
    outside_or_unscheduled_weighted: string
  }

  const { result, valueSnapshot } = await withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const result = await client.query<ReportRow>(
      `WITH scope AS (
       SELECT pipeline.id
       FROM pipeline_spaces pipeline
       WHERE pipeline.id = $1::uuid
         AND pipeline.workspace_organization_id = $2::uuid
     ),
     bounds AS (
       SELECT
         $3::timestamptz AS start_at,
         $4::timestamptz AS end_at,
         $5::text AS time_zone,
         $6::date AS snapshot_date
     ),
     forecast_bounds AS (
       SELECT bounds.snapshot_date, date_trunc('month', bounds.snapshot_date)::date AS start_month
       FROM bounds
     ),
     forecast_months AS (
       SELECT generate_series(
         forecast_bounds.start_month,
         forecast_bounds.start_month + interval '5 months',
         interval '1 month'
       )::date AS month_start
       FROM forecast_bounds
     ),
     all_opportunity_snapshot AS (
       SELECT
         opportunity.expected_close,
         initcap(lower(COALESCE(NULLIF(btrim(opportunity.stage), ''), 'Unstaged'))) AS stage,
         lower(btrim(COALESCE(opportunity.stage, ''))) AS stage_key,
         lower(btrim(COALESCE(opportunity.status, ''))) AS status_key,
         upper(btrim(COALESCE(opportunity.priority, ''))) AS priority_key,
         COALESCE(opportunity.amount, 0) AS amount,
         COALESCE(opportunity.probability, 0) AS probability,
         opportunity.probability AS raw_probability
       FROM crm_opportunities opportunity
       JOIN scope ON scope.id = opportunity.pipeline_id
     ),
     active_opportunity_snapshot AS (
       SELECT *
       FROM all_opportunity_snapshot
       WHERE status_key NOT IN ('won', 'lost', 'closed', 'abandoned')
     ),
     forecast_month_totals AS (
       SELECT
         date_trunc('month', opportunity.expected_close)::date AS month_start,
         sum(opportunity.amount) AS potential,
         sum(opportunity.amount * opportunity.probability / 100) AS weighted
       FROM active_opportunity_snapshot opportunity
       CROSS JOIN forecast_bounds
       WHERE opportunity.expected_close >= forecast_bounds.start_month
         AND opportunity.expected_close < forecast_bounds.start_month + interval '6 months'
       GROUP BY date_trunc('month', opportunity.expected_close)::date
     ),
     forecast_stage_totals AS (
       SELECT
         date_trunc('month', opportunity.expected_close)::date AS month_start,
         min(opportunity.stage) AS stage,
         sum(opportunity.amount) AS value
       FROM active_opportunity_snapshot opportunity
       CROSS JOIN forecast_bounds
       WHERE opportunity.expected_close >= forecast_bounds.start_month
         AND opportunity.expected_close < forecast_bounds.start_month + interval '6 months'
       GROUP BY date_trunc('month', opportunity.expected_close)::date, opportunity.stage_key
     ),
     active_stage_summary AS (
       SELECT
         min(opportunity.stage) AS label,
         count(*)::integer AS count,
         sum(opportunity.amount) AS value,
         sum(opportunity.amount * opportunity.probability / 100) AS weighted
       FROM active_opportunity_snapshot opportunity
       GROUP BY opportunity.stage_key
     ),
     active_close_quarter_summary AS (
       SELECT
         CASE
           WHEN opportunity.expected_close IS NULL THEN 'No close date'
           ELSE 'Q' || extract(quarter FROM opportunity.expected_close)::integer::text
             || ' ' || extract(year FROM opportunity.expected_close)::integer::text
         END AS label,
         count(*)::integer AS count,
         sum(opportunity.amount) AS value,
         sum(opportunity.amount * opportunity.probability / 100) AS weighted,
         min(opportunity.expected_close) AS sort_date
       FROM active_opportunity_snapshot opportunity
       GROUP BY CASE
         WHEN opportunity.expected_close IS NULL THEN 'No close date'
         ELSE 'Q' || extract(quarter FROM opportunity.expected_close)::integer::text
           || ' ' || extract(year FROM opportunity.expected_close)::integer::text
       END
     ),
     attention_flags AS (
       SELECT
         (opportunity.status_key NOT IN ('won', 'lost', 'closed', 'abandoned'))
           <> (opportunity.stage_key NOT IN ('closed', 'closed delayed', 'won', 'loss')) AS lifecycle_conflict,
         opportunity.status_key NOT IN ('won', 'lost', 'closed', 'abandoned')
           AND opportunity.expected_close < forecast_bounds.snapshot_date AS overdue,
         opportunity.status_key NOT IN ('won', 'lost', 'closed', 'abandoned')
           AND opportunity.expected_close IS NULL AS missing_close_date,
         opportunity.raw_probability IS NULL
           OR opportunity.raw_probability < 0
           OR opportunity.raw_probability > 100 AS invalid_probability
       FROM all_opportunity_snapshot opportunity
       CROSS JOIN forecast_bounds
     ),
     attention_summary AS (
       SELECT
         count(*) FILTER (
           WHERE lifecycle_conflict OR overdue OR missing_close_date OR invalid_probability
         )::integer AS total,
         count(*) FILTER (WHERE lifecycle_conflict)::integer AS lifecycle_conflicts,
         count(*) FILTER (WHERE overdue)::integer AS overdue,
         count(*) FILTER (WHERE missing_close_date)::integer AS missing_close_date,
         count(*) FILTER (WHERE invalid_probability)::integer AS invalid_probability
       FROM attention_flags
     ),
     forecast_summary AS (
       SELECT
         (SELECT COALESCE(
            jsonb_agg(
              jsonb_build_object(
                'month', to_char(month.month_start, 'YYYY-MM'),
                'potential', COALESCE(total.potential, 0),
                'weighted', COALESCE(total.weighted, 0),
                'stages', COALESCE((
                  SELECT jsonb_agg(
                    jsonb_build_object('stage', stage.stage, 'value', stage.value)
                    ORDER BY stage.stage
                  )
                  FROM forecast_stage_totals stage
                  WHERE stage.month_start = month.month_start
                ), '[]'::jsonb)
              )
              ORDER BY month.month_start
            ),
            '[]'::jsonb
          )
          FROM forecast_months month
          LEFT JOIN forecast_month_totals total ON total.month_start = month.month_start) AS months,
         COALESCE(sum(opportunity.amount) FILTER (
           WHERE opportunity.expected_close IS NULL
              OR opportunity.expected_close < forecast_bounds.start_month
              OR opportunity.expected_close >= forecast_bounds.start_month + interval '6 months'
         ), 0) AS outside_or_unscheduled_potential,
         COALESCE(sum(opportunity.amount * opportunity.probability / 100) FILTER (
           WHERE opportunity.expected_close IS NULL
              OR opportunity.expected_close < forecast_bounds.start_month
              OR opportunity.expected_close >= forecast_bounds.start_month + interval '6 months'
         ), 0) AS outside_or_unscheduled_weighted
       FROM forecast_bounds
       LEFT JOIN active_opportunity_snapshot opportunity ON true
       GROUP BY forecast_bounds.start_month
     ),
     normalized_interactions AS (
       SELECT
         date_trunc(
           'month',
           COALESCE(interaction.occurred_at, interaction.created_at) AT TIME ZONE bounds.time_zone
         )::date AS month_start,
         lower(regexp_replace(
           btrim(COALESCE(interaction.interaction_type, '')),
           '[[:space:]_-]+',
           ' ',
           'g'
         )) AS interaction_type
       FROM crm_interactions interaction
       JOIN scope ON scope.id = interaction.pipeline_id
       LEFT JOIN crm_contacts contact ON contact.pipeline_id = interaction.pipeline_id AND contact.id = interaction.contact_id
       LEFT JOIN crm_leads lead ON lead.pipeline_id = interaction.pipeline_id AND lead.id = interaction.lead_id
       LEFT JOIN crm_opportunities opportunity ON opportunity.pipeline_id = interaction.pipeline_id AND opportunity.id = interaction.opportunity_id
       LEFT JOIN crm_meetings meeting ON meeting.pipeline_id = interaction.pipeline_id AND meeting.id = interaction.meeting_id
       CROSS JOIN bounds
       WHERE COALESCE(interaction.occurred_at, interaction.created_at) >= bounds.start_at
         AND COALESCE(interaction.occurred_at, interaction.created_at) < bounds.end_at
         AND ${activeCrmRecordSql('interaction')}
         AND ($7::text = 'all' OR EXISTS (
           SELECT 1 FROM crm_organizations company
           WHERE company.pipeline_id = interaction.pipeline_id
             AND company.relationship_type = 'customer'
             AND lower(btrim(COALESCE(company.account_type, ''))) IN ('customer', 'prospect')
             AND ${activeCrmRecordSql('company')}
             AND (company.id = COALESCE(interaction.organization_id, contact.organization_id,
               lead.organization_id, opportunity.organization_id, meeting.organization_id) OR EXISTS (
               SELECT 1 FROM crm_interaction_organizations company_link
               WHERE company_link.pipeline_id = interaction.pipeline_id
                 AND company_link.interaction_id = interaction.id
                 AND company_link.organization_id = company.id
             ))
         ))
     ),
     categorized_interactions AS (
       SELECT
         month_start,
         CASE
           WHEN interaction_type IN ('direct mail', 'directmail') THEN 'direct_mail'
           WHEN interaction_type IN ('linkedin', 'linked in') THEN 'linked_in'
           WHEN interaction_type IN ('email', 'emails', 'e mail') THEN 'email'
           WHEN interaction_type IN ('call', 'calls', 'phone', 'phone call') THEN 'call'
           WHEN interaction_type IN ('in person', 'meeting', 'meetings') THEN 'in_person'
           WHEN interaction_type IN ('note', 'notes') THEN 'note'
           WHEN interaction_type IN ('campaign', 'campaigns') THEN 'campaign'
           ELSE 'other'
         END AS interaction_bucket
       FROM normalized_interactions
     ),
     months AS (
       SELECT generate_series(
         date_trunc('month', bounds.start_at AT TIME ZONE bounds.time_zone),
         date_trunc('month', (bounds.end_at - interval '1 microsecond') AT TIME ZONE bounds.time_zone),
         interval '1 month'
       )::date AS month_start
       FROM bounds
     ),
     summary AS (
       SELECT
         (SELECT count(*)
          FROM crm_contacts contact
          JOIN scope ON scope.id = contact.pipeline_id
          CROSS JOIN bounds
          WHERE contact.created_at >= bounds.start_at
            AND contact.created_at < bounds.end_at)::text AS contacts_added,
         (SELECT count(*) FROM categorized_interactions)::text AS interactions,
         (SELECT count(*)
          FROM crm_opportunities opportunity
          JOIN scope ON scope.id = opportunity.pipeline_id
          CROSS JOIN bounds
          WHERE opportunity.created_at >= bounds.start_at
            AND opportunity.created_at < bounds.end_at)::text AS opportunities_created,
         (SELECT count(*)
          FROM crm_contacts contact
          JOIN scope ON scope.id = contact.pipeline_id)::text AS total_contacts,
         (SELECT count(*) FROM active_opportunity_snapshot WHERE status_key = 'open')::text AS open_opportunities,
         (SELECT count(*) FROM active_opportunity_snapshot WHERE status_key = 'on hold')::text AS on_hold_opportunities,
         (SELECT count(*) FROM active_opportunity_snapshot WHERE priority_key IN ('A+', 'A'))::text AS high_priority_active_opportunities,
         (SELECT count(*)
          FROM crm_opportunities opportunity
          JOIN scope ON scope.id = opportunity.pipeline_id
          WHERE lower(btrim(COALESCE(opportunity.status, ''))) IN ('won', 'closed'))::text AS won_opportunities,
         (SELECT count(*)
          FROM crm_opportunities opportunity
          JOIN scope ON scope.id = opportunity.pipeline_id
          WHERE lower(btrim(COALESCE(opportunity.status, ''))) IN ('lost', 'abandoned'))::text AS lost_opportunities,
         (SELECT COALESCE(
            jsonb_agg(
              jsonb_build_object('stage', stage_counts.stage, 'count', stage_counts.count)
              ORDER BY stage_counts.stage
            ),
            '[]'::jsonb
          )::text
          FROM (
            SELECT
              initcap(lower(COALESCE(NULLIF(btrim(opportunity.stage), ''), 'Unstaged'))) AS stage,
              count(*)::integer AS count
            FROM crm_opportunities opportunity
            JOIN scope ON scope.id = opportunity.pipeline_id
            GROUP BY lower(COALESCE(NULLIF(btrim(opportunity.stage), ''), 'Unstaged'))
          ) stage_counts) AS opportunity_stage_counts,
         (SELECT COALESCE(
            jsonb_agg(
              jsonb_build_object(
                'label', stage.label,
                'count', stage.count,
                'value', stage.value,
                'weighted', stage.weighted
              ) ORDER BY stage.label
            ), '[]'::jsonb
          )::text FROM active_stage_summary stage) AS active_by_stage,
         (SELECT COALESCE(
            jsonb_agg(
              jsonb_build_object(
                'label', quarter.label,
                'count', quarter.count,
                'value', quarter.value,
                'weighted', quarter.weighted
              ) ORDER BY quarter.sort_date NULLS LAST
            ), '[]'::jsonb
          )::text FROM active_close_quarter_summary quarter) AS active_by_close_quarter,
         attention_summary.total::text AS attention_total,
         attention_summary.lifecycle_conflicts::text AS attention_lifecycle_conflicts,
         attention_summary.overdue::text AS attention_overdue,
         attention_summary.missing_close_date::text AS attention_missing_close_date,
         attention_summary.invalid_probability::text AS attention_invalid_probability,
         forecast_summary.months::text AS forecast_months,
         forecast_summary.outside_or_unscheduled_potential::text AS outside_or_unscheduled_potential,
         forecast_summary.outside_or_unscheduled_weighted::text AS outside_or_unscheduled_weighted
       FROM forecast_summary
       CROSS JOIN attention_summary
     ),
     interaction_months AS (
       SELECT
         month_start,
         count(*) AS total,
         count(*) FILTER (WHERE interaction_bucket = 'direct_mail') AS direct_mail,
         count(*) FILTER (WHERE interaction_bucket = 'linked_in') AS linked_in,
         count(*) FILTER (WHERE interaction_bucket = 'email') AS email,
         count(*) FILTER (WHERE interaction_bucket = 'call') AS call,
         count(*) FILTER (WHERE interaction_bucket = 'in_person') AS in_person,
         count(*) FILTER (WHERE interaction_bucket = 'note') AS note,
         count(*) FILTER (WHERE interaction_bucket = 'campaign') AS campaign,
         count(*) FILTER (WHERE interaction_bucket = 'other') AS other
       FROM categorized_interactions
       GROUP BY month_start
     )
     SELECT
       summary.contacts_added,
       summary.interactions,
       summary.opportunities_created,
       summary.total_contacts,
       summary.open_opportunities,
       summary.on_hold_opportunities,
       summary.high_priority_active_opportunities,
       summary.won_opportunities,
       summary.lost_opportunities,
       summary.opportunity_stage_counts,
       summary.active_by_stage,
       summary.active_by_close_quarter,
       summary.attention_total,
       summary.attention_lifecycle_conflicts,
       summary.attention_overdue,
       summary.attention_missing_close_date,
       summary.attention_invalid_probability,
       summary.forecast_months,
       summary.outside_or_unscheduled_potential,
       summary.outside_or_unscheduled_weighted,
       to_char(months.month_start, 'YYYY-MM') AS month,
       COALESCE(interaction_months.total, 0)::text AS total,
       COALESCE(interaction_months.direct_mail, 0)::text AS direct_mail,
       COALESCE(interaction_months.linked_in, 0)::text AS linked_in,
       COALESCE(interaction_months.email, 0)::text AS email,
       COALESCE(interaction_months.call, 0)::text AS call,
       COALESCE(interaction_months.in_person, 0)::text AS in_person,
       COALESCE(interaction_months.note, 0)::text AS note,
       COALESCE(interaction_months.campaign, 0)::text AS campaign,
       COALESCE(interaction_months.other, 0)::text AS other
     FROM scope
     CROSS JOIN summary
     CROSS JOIN months
     LEFT JOIN interaction_months ON interaction_months.month_start = months.month_start
     ORDER BY months.month_start`,
      [input.pipelineId, input.organizationId, input.startAt, input.endAtExclusive, input.timeZone, input.snapshotDate, interactionScope],
    )
    if (!result.rows.length) throw new Error('Pipeline reporting scope was not found')
    const valueSnapshot = await readCrmPipelineValueSnapshotWithClient(client, input)
    return { result, valueSnapshot }
  })

  const first = result.rows[0]
  const snapshot = normalizePipelineReportingSnapshot({
    totalContacts: first.total_contacts,
    totalOpportunities: valueSnapshot.totalOpportunities,
    activeOpportunities: valueSnapshot.activeOpportunities,
    openOpportunities: first.open_opportunities,
    onHoldOpportunities: first.on_hold_opportunities,
    highPriorityActiveOpportunities: first.high_priority_active_opportunities,
    wonOpportunities: first.won_opportunities,
    lostOpportunities: first.lost_opportunities,
    activePipelineValue: valueSnapshot.activePipelineValue,
    weightedPipelineValue: valueSnapshot.weightedPipelineValue,
    opportunitiesByStage: first.opportunity_stage_counts,
    activeByStage: first.active_by_stage,
    activeByCloseQuarter: first.active_by_close_quarter,
    attentionTotal: first.attention_total,
    attentionLifecycleConflicts: first.attention_lifecycle_conflicts,
    attentionOverdue: first.attention_overdue,
    attentionMissingCloseDate: first.attention_missing_close_date,
    attentionInvalidProbability: first.attention_invalid_probability,
    forecastMonths: first.forecast_months,
    outsideOrUnscheduledPotential: first.outside_or_unscheduled_potential,
    outsideOrUnscheduledWeighted: first.outside_or_unscheduled_weighted,
  }) as CrmPipelineReportingSnapshot
  return {
    contactsAdded: finite(first.contacts_added),
    interactions: finite(first.interactions),
    opportunitiesCreated: finite(first.opportunities_created),
    interactionsByMonth: result.rows.map((row) => ({
      month: row.month,
      label: crmPipelineReportingMonthLabel(row.month),
      total: finite(row.total),
      types: {
        directMail: finite(row.direct_mail),
        linkedIn: finite(row.linked_in),
        email: finite(row.email),
        call: finite(row.call),
        inPerson: finite(row.in_person),
        note: finite(row.note),
        campaign: finite(row.campaign),
        other: finite(row.other),
      },
    })),
    snapshot,
  }
}

export async function readCrmSummaryFromPostgres(pipelineId: string): Promise<CrmSummary> {
  const { result, valueSnapshot } = await withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const result = await client.query<Record<string, string>>(
      `
      SELECT
        (SELECT count(*) FROM crm_organizations organization
         WHERE pipeline_id = $1::uuid
           AND ${activeCrmRecordSql('organization')})::text AS organizations,
        (SELECT count(*) FROM crm_contacts contact WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('contact')})::text AS contacts,
        (SELECT count(*) FROM crm_products product
         WHERE pipeline_id = $1::uuid
           AND ${activeCrmRecordSql('product')})::text AS products,
        (SELECT count(*) FROM crm_leads lead WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('lead')})::text AS leads,
        (SELECT count(*) FROM crm_meetings WHERE pipeline_id = $1::uuid)::text AS meetings,
        (SELECT count(*) FROM crm_interactions interaction WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('interaction')})::text AS interactions,
        (SELECT count(*)
         FROM crm_interactions interaction
         LEFT JOIN crm_contacts contact ON contact.id = interaction.contact_id
         LEFT JOIN crm_leads lead ON lead.id = interaction.lead_id
         LEFT JOIN crm_opportunities opportunity ON opportunity.id = interaction.opportunity_id
         LEFT JOIN crm_meetings meeting ON meeting.id = interaction.meeting_id
         WHERE interaction.pipeline_id = $1::uuid
           AND ${activeCrmRecordSql('interaction')}
           AND COALESCE(
             interaction.organization_id, contact.organization_id, lead.organization_id,
             opportunity.organization_id, meeting.organization_id
           ) IS NULL)::text AS needs_review_interactions,
        (SELECT count(*) FROM crm_campaigns campaign WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('campaign')})::text AS campaigns,
        (SELECT count(*) FROM (
          SELECT sync_status FROM crm_organizations organization
            WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('organization')}
          UNION ALL SELECT sync_status FROM crm_contacts contact WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('contact')}
          UNION ALL SELECT sync_status FROM crm_products product
            WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('product')}
          UNION ALL SELECT sync_status FROM crm_leads lead WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('lead')}
          UNION ALL SELECT sync_status FROM crm_opportunities WHERE pipeline_id = $1::uuid
          UNION ALL SELECT sync_status FROM crm_meetings WHERE pipeline_id = $1::uuid
          UNION ALL SELECT sync_status FROM crm_interactions interaction WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('interaction')}
          UNION ALL SELECT sync_status FROM crm_campaigns campaign WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('campaign')}
        ) records WHERE sync_status IN ('pending', 'syncing'))::text AS pending_sync,
        (SELECT count(*) FROM (
          SELECT sync_status FROM crm_organizations organization
            WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('organization')}
          UNION ALL SELECT sync_status FROM crm_contacts contact WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('contact')}
          UNION ALL SELECT sync_status FROM crm_products product
            WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('product')}
          UNION ALL SELECT sync_status FROM crm_leads lead WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('lead')}
          UNION ALL SELECT sync_status FROM crm_opportunities WHERE pipeline_id = $1::uuid
          UNION ALL SELECT sync_status FROM crm_meetings WHERE pipeline_id = $1::uuid
          UNION ALL SELECT sync_status FROM crm_interactions interaction WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('interaction')}
          UNION ALL SELECT sync_status FROM crm_campaigns campaign WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('campaign')}
        ) records WHERE sync_status = 'failed')::text AS failed_sync
    `,
      [pipelineId],
    )
    const valueSnapshot = await readCrmPipelineValueSnapshotWithClient(client, { pipelineId })
    return { result, valueSnapshot }
  })
  const row = result.rows[0] || {}
  return {
    organizations: finite(row.organizations), contacts: finite(row.contacts), products: finite(row.products), leads: finite(row.leads),
    opportunities: valueSnapshot.totalOpportunities, activeOpportunities: valueSnapshot.activeOpportunities,
    meetings: finite(row.meetings), interactions: finite(row.interactions),
    campaigns: finite(row.campaigns), openPipelineValue: valueSnapshot.activePipelineValue,
    activePipelineValue: valueSnapshot.activePipelineValue,
    weightedPipelineValue: valueSnapshot.weightedPipelineValue, pendingSync: finite(row.pending_sync), failedSync: finite(row.failed_sync),
    needsReviewInteractions: finite(row.needs_review_interactions),
  }
}

export async function readCrmLastSyncedAtFromPostgres(pipelineId: string): Promise<string | null> {
  const result = await query<{ crm_last_synced_at: string | null }>(
    `SELECT crm_last_synced_at::text
     FROM pipeline_spaces
     WHERE id = $1::uuid
     LIMIT 1`,
    [pipelineId],
  )
  return result.rows[0]?.crm_last_synced_at || null
}

export async function readCrmRecordReference(input: {
  pipelineId: string
  entity: CrmEntity
  id: string
}) {
  const table = ENTITY_TABLE[input.entity]
  const result = await query<Record<string, unknown>>(
    `SELECT id::text, reference_code, source_key, suitecrm_id,
       COALESCE(to_jsonb(record)->>'name', to_jsonb(record)->>'full_name', to_jsonb(record)->>'subject') AS display_name,
       COALESCE(to_jsonb(record)->>'organization_name', '') AS organization_name,
       to_jsonb(record)->>'organization_id' AS organization_id,
       to_jsonb(record)->>'contact_id' AS contact_id,
       to_jsonb(record)->>'lead_id' AS lead_id,
       to_jsonb(record)->>'opportunity_id' AS opportunity_id,
       to_jsonb(record)->>'meeting_id' AS meeting_id,
       to_jsonb(record)->>'campaign_id' AS campaign_id,
       to_jsonb(record)->>'agent_email' AS agent_email,
       to_jsonb(record)->>'agent_name' AS agent_name,
       COALESCE(to_jsonb(record)->>'email', '') AS email,
       COALESCE(to_jsonb(record)->>'phone_mobile', to_jsonb(record)->>'phone_work', to_jsonb(record)->>'phone', '') AS phone,
       COALESCE(to_jsonb(record)->>'email_opt_out', 'false') AS email_opt_out,
       to_jsonb(record)->>'workspace_organization_id' AS workspace_organization_id,
       to_jsonb(record)->>'parent_organization_id' AS parent_organization_id,
       COALESCE(to_jsonb(record)->>'relationship_type', '') AS relationship_type,
       COALESCE(to_jsonb(record)->'source_payload', '{}'::jsonb) AS source_payload,
       to_jsonb(record)->>'external_event_id' AS external_event_id,
       COALESCE(to_jsonb(record)->>'status', '') AS record_status
     FROM ${table} record
     WHERE pipeline_id = $1::uuid AND id = $2::uuid
       AND ${activeCrmRecordSql('record')}
     LIMIT 1`,
    [input.pipelineId, input.id],
  )
  const row = result.rows[0]
  if (!row) throw new Error('CRM record not found')
  const sourcePayload = row.source_payload && typeof row.source_payload === 'object'
    && !Array.isArray(row.source_payload)
    ? row.source_payload as Record<string, unknown>
    : {}
  const contactIds = input.entity === 'interactions' || input.entity === 'meetings'
    ? (await query<{ contact_id: string }>(
        `SELECT contact_id::text
         FROM ${input.entity === 'meetings' ? 'crm_meeting_contacts' : 'crm_interaction_contacts'}
         WHERE pipeline_id = $1::uuid AND ${input.entity === 'meetings' ? 'meeting_id' : 'interaction_id'} = $2::uuid
         ORDER BY sort_order, contact_id`,
        [input.pipelineId, input.id],
      )).rows.map((contact) => contact.contact_id)
    : []
  return {
    id: String(row.id),
    referenceCode: clean(row.reference_code),
    shortUrl: crmReferenceShortUrl(row.reference_code),
    sourceKey: String(row.source_key),
    suiteCrmId: nullable(row.suitecrm_id),
    name: clean(row.display_name),
    organizationName: clean(row.organization_name),
    organizationId: nullable(row.organization_id),
    contactId: nullable(row.contact_id),
    contactIds,
    leadId: nullable(row.lead_id),
    opportunityId: nullable(row.opportunity_id),
    meetingId: nullable(row.meeting_id),
    campaignId: nullable(row.campaign_id),
    agentEmail: nullable(row.agent_email),
    agentName: clean(row.agent_name),
    email: clean(row.email),
    phone: clean(row.phone),
    emailOptOut: row.email_opt_out === true || clean(row.email_opt_out) === 'true',
    workspaceOrganizationId: nullable(row.workspace_organization_id),
    parentOrganizationId: nullable(row.parent_organization_id),
    relationshipType: clean(row.relationship_type),
    sourcePayload,
    externalEventId: nullable(row.external_event_id),
    status: clean(row.record_status),
  }
}

export function crmEntityForReferenceCode(referenceValue: unknown): CrmEntity | null {
  const prefix = clean(referenceValue).slice(0, 2).toLowerCase()
  return ({
    ga: 'organizations',
    gc: 'contacts',
    gp: 'products',
    gl: 'leads',
    go: 'opportunities',
    gm: 'meetings',
    gi: 'interactions',
    gk: 'campaigns',
  } as Record<string, CrmEntity>)[prefix] || null
}

export async function resolveCrmReferenceCode(referenceValue: unknown): Promise<string> {
  const referenceCode = clean(referenceValue).toLowerCase()
  if (!/^g[aciklmop](?:[0-9]{7}|[0-9a-v]{12})$/.test(referenceCode)) throw new Error('CRM reference is invalid')
  if (!isPostgresStorageEnabled()) return referenceCode
  try {
    const result = await query<{ canonical_code: string }>(
      `SELECT COALESCE(
         alias.canonical_code,
         product_alias.canonical_code,
         registry.canonical_code
       ) AS canonical_code
       FROM crm_reference_registry registry
       LEFT JOIN crm_reference_aliases alias
         ON alias.alias_code = registry.reference_code
       LEFT JOIN LATERAL (
         SELECT canonical.reference_code AS canonical_code
         FROM crm_products archived_product
         JOIN crm_product_identity_aliases product_identity
           ON product_identity.pipeline_id = archived_product.pipeline_id
          AND product_identity.alias_product_id = archived_product.id
         JOIN crm_products canonical
           ON canonical.pipeline_id = product_identity.pipeline_id
          AND canonical.id = product_identity.canonical_product_id
         WHERE archived_product.reference_code = registry.reference_code
         LIMIT 1
       ) product_alias ON true
       WHERE registry.reference_code = $1
       LIMIT 1`,
      [referenceCode],
    )
    return clean(result.rows[0]?.canonical_code) || referenceCode
  } catch (error) {
    if ((error as { code?: string })?.code === '42P01') return referenceCode
    throw error
  }
}

export async function resolveCrmReferenceRoute(referenceValue: unknown, options: {
  actorEmail?: unknown
  requestedPipelineId?: unknown
} = {}) {
  const referenceCode = await resolveCrmReferenceCode(referenceValue)
  const entity = crmEntityForReferenceCode(referenceCode)
  if (!entity || !isPostgresStorageEnabled()) return { referenceCode, pipelineId: null, found: false }
  const actorEmail = clean(options.actorEmail).toLowerCase()
  const requestedPipelineId = /^[0-9a-f-]{36}$/i.test(clean(options.requestedPipelineId))
    ? clean(options.requestedPipelineId)
    : ''
  try {
    const result = await query<{ pipeline_id: string }>(
      `SELECT pipeline.id::text AS pipeline_id
       FROM ${ENTITY_TABLE[entity]} record
       JOIN pipeline_spaces pipeline ON pipeline.id = record.pipeline_id
       LEFT JOIN pipeline_space_members membership
         ON membership.pipeline_id = pipeline.id AND membership.user_email = $2
       WHERE record.reference_code = $1
         AND ${activeCrmRecordSql('record')}
         AND NOT pipeline.reference_access_disabled
         AND ($2 = '' OR pipeline.owner_email = $2 OR membership.user_email = $2)
       ORDER BY
         CASE
           WHEN pipeline.id::text = $3 THEN 0
           WHEN pipeline.owner_email = $2 THEN 1
           WHEN membership.user_email = $2 THEN 2
           ELSE 3
         END,
         pipeline.is_default DESC,
         pipeline.created_at,
         pipeline.id
       LIMIT 1`,
      [referenceCode, actorEmail, requestedPipelineId],
    )
    const pipelineId = result.rows[0]?.pipeline_id || null
    return { referenceCode, pipelineId, found: Boolean(pipelineId) }
  } catch (error) {
    if ((error as { code?: string })?.code === '42P01') return { referenceCode, pipelineId: null, found: false }
    throw error
  }
}

export async function readCrmRecordByReference(input: {
  pipelineId: string
  referenceCode: unknown
}) {
  const referenceCode = await resolveCrmReferenceCode(input.referenceCode)
  const entity = crmEntityForReferenceCode(referenceCode)
  if (!entity || !/^g[aciklmop](?:[0-9]{7}|[0-9a-v]{12})$/.test(referenceCode)) throw new Error('CRM reference is invalid')
  const table = ENTITY_TABLE[entity]
  const result = await query<{ id: string }>(
    `SELECT id::text FROM ${table} record
     WHERE pipeline_id = $1::uuid AND reference_code = $2
       AND ${activeCrmRecordSql('record')}
     LIMIT 1`,
    [input.pipelineId, referenceCode],
  )
  if (!result.rows[0]) throw new Error('CRM record not found')
  return {
    entity,
    ...(await readCrmRecordReference({ pipelineId: input.pipelineId, entity, id: result.rows[0].id })),
  }
}

export async function ensurePipelineCrmReferenceLinks(pipelineId: string) {
  const origin = appPublicUrl()
  if (!origin.startsWith('https://')) return 0
  const result = await withTransaction(async client => {
    await lockCrmMutation(client, `crm-record-lifecycle:${pipelineId}`)
    return client.query(
    `WITH RECURSIVE records AS (
       SELECT reference_code, name AS title, 'organizations'::text AS entity, email
         FROM crm_organizations organization
         WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('organization')}
       UNION ALL SELECT reference_code, full_name, 'contacts', email FROM crm_contacts contact
         WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('contact')}
       UNION ALL SELECT reference_code, name, 'products', NULL::text
         FROM crm_products product
         WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('product')}
       UNION ALL SELECT reference_code, full_name, 'leads', email FROM crm_leads lead
         WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('lead')}
       UNION ALL SELECT reference_code, name, 'opportunities', NULL::text FROM crm_opportunities WHERE pipeline_id = $1::uuid
       UNION ALL SELECT reference_code, subject, 'meetings', NULL::text FROM crm_meetings WHERE pipeline_id = $1::uuid
       UNION ALL SELECT reference_code, subject, 'interactions', NULL::text FROM crm_interactions interaction
         WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('interaction')}
       UNION ALL SELECT reference_code, name, 'campaigns', NULL::text FROM crm_campaigns campaign
         WHERE pipeline_id = $1::uuid AND ${activeCrmRecordSql('campaign')}
     ), owner AS (
       SELECT pipeline.owner_email, pipeline.workspace_organization_id AS organization_id
       FROM pipeline_spaces pipeline
       WHERE pipeline.id = $1::uuid
         AND pipeline.workspace_organization_id IS NOT NULL
         AND NOT pipeline.reference_access_disabled
       FOR SHARE OF pipeline
     ), links AS (
       SELECT records.reference_code AS slug,
         $2 || '/crm/' || records.reference_code AS destination_url,
         records.title,
         ARRAY['crm', records.entity, records.reference_code]::text[] AS tags
       FROM records
       UNION ALL
       SELECT 'mail-' || records.reference_code,
         $2 || '/crm/' || records.reference_code || '?action=compose-email',
         'Email ' || records.title,
         ARRAY['crm', 'email', records.entity, records.reference_code]::text[]
       FROM records
       WHERE records.entity IN ('organizations', 'contacts')
         AND NULLIF(btrim(records.email), '') IS NOT NULL
     )
     INSERT INTO short_links (
       owner_email, organization_root_id, source_app, slug, destination_url, title, tags, created_at, updated_at
     )
     SELECT owner.owner_email, owner.organization_id, 'clawpilot-crm', links.slug,
       links.destination_url, left(links.title, 200), links.tags, now(), now()
     FROM links CROSS JOIN owner
     ON CONFLICT (slug) DO UPDATE SET
       organization_root_id = EXCLUDED.organization_root_id,
       destination_url = EXCLUDED.destination_url,
       title = EXCLUDED.title,
       tags = EXCLUDED.tags,
       deleted_at = NULL,
       disabled_at = NULL,
       updated_at = now()
     WHERE short_links.source_app = 'clawpilot-crm'
       AND short_links.owner_email = EXCLUDED.owner_email
       AND (short_links.destination_url, short_links.title, short_links.tags, short_links.deleted_at, short_links.disabled_at)
         IS DISTINCT FROM (EXCLUDED.destination_url, EXCLUDED.title, EXCLUDED.tags, NULL, NULL)`,
    [pipelineId, origin],
  )
  })
  return result.rowCount || 0
}

/** Serialize claim/failure decisions with admission before taking outbox locks.
 * Migrations 0375-0377 must exist even while native publication is disabled;
 * missing or contradictory control state must never enable legacy fallback. */
async function lockNativeEmailPublicationModeWithClient(client: PoolClient) {
  const result = await client.query<{ enabled: boolean; active_operation_id: string | null; active_transition_id: string | null }>(
    'SELECT enabled, active_operation_id, active_transition_id FROM crm_native_email_publication_control WHERE singleton FOR UPDATE',
  )
  const control = result.rows[0]
  if (result.rows.length !== 1 || typeof control.enabled !== 'boolean'
    || (control.active_operation_id !== null && (typeof control.active_operation_id !== 'string'
      || !/^[a-f0-9]{64}(?![\s\S])/.test(control.active_operation_id)))
    || (control.active_transition_id !== null && (typeof control.active_transition_id !== 'string'
      || !/^[a-f0-9]{64}(?![\s\S])/.test(control.active_transition_id)))
    || (!control.enabled && (control.active_operation_id !== null || control.active_transition_id !== null))
    || (control.active_operation_id !== null && control.active_transition_id !== null)) {
    throw new Error('Native Email publication control is missing or inconsistent')
  }
  return { enabled: control.enabled, activeOperationId: control.active_operation_id, activeTransitionId: control.active_transition_id }
}

function nativeEmailOutboxTouchesEmail(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const record = payload as Record<string, unknown>
  return record.suiteCrmModule === 'Emails' || record.previousSuiteCrmModule === 'Emails'
}

export async function claimSuiteCrmOutboxInPostgres(input: { limit?: number; maxAttempts?: number; leaseSeconds?: number } = {}) {
  const limit = Math.max(1, Math.min(Math.trunc(Number(input.limit) || 10), 50))
  const maxAttempts = Math.max(1, Math.min(Math.trunc(Number(input.maxAttempts) || 8), 20))
  const leaseSeconds = Math.max(60, Math.min(Math.trunc(Number(input.leaseSeconds) || 300), 1800))
  const lockToken = crypto.randomUUID()
  return withTransaction(async (client) => {
    const nativeEmailMode = await lockNativeEmailPublicationModeWithClient(client)
    await client.query("SELECT set_config('clawpilot.crm_shared_write_v1', 'on', true)")
    await client.query(
      `UPDATE sync_outbox SET status = 'failed', last_error = COALESCE(last_error, 'SuiteCRM worker lease expired'),
       available_at = now(), locked_at = NULL, lock_token = NULL, updated_at = now()
       WHERE target_system = 'suitecrm' AND status = 'processing'
       AND ${nativeEmailOutboxUnresolvedGuardSql()}
       AND (locked_at IS NULL OR locked_at < now() - ($1::text || ' seconds')::interval)`,
      [leaseSeconds],
    )
    const result = await client.query<Record<string, unknown>>(
      `WITH candidates AS (
         SELECT id FROM sync_outbox
         WHERE target_system = 'suitecrm' AND operation IN ('upsert_record', 'delete_record', 'reproject_record', 'upsert_user_identity', 'patch_account_description')
           AND status IN ('queued', 'failed') AND attempts < $1 AND available_at <= now()
           AND ${nativeEmailOutboxUnresolvedGuardSql()}
           AND NOT ($4::boolean AND (COALESCE(payload->>'suiteCrmModule', '') = 'Emails'
             OR COALESCE(payload->>'previousSuiteCrmModule', '') = 'Emails'))
           AND NOT ($5::boolean AND operation = 'upsert_user_identity')
         ORDER BY available_at, created_at FOR UPDATE SKIP LOCKED LIMIT $2
       )
       UPDATE sync_outbox outbox SET status = 'processing', attempts = outbox.attempts + 1,
         locked_at = now(), lock_token = $3, updated_at = now()
       FROM candidates WHERE outbox.id = candidates.id
       RETURNING outbox.id::text, outbox.aggregate_type, outbox.aggregate_id, outbox.operation,
         outbox.payload, outbox.idempotency_key, outbox.attempts,
         outbox.lock_token`,
      [maxAttempts, limit, lockToken, nativeEmailMode.enabled
        && (nativeEmailMode.activeOperationId !== null || nativeEmailMode.activeTransitionId !== null), nativeEmailMode.enabled],
    )
    for (const row of result.rows) {
      const entity = String(row.aggregate_type).replace(/^crm_/, '') as CrmEntity
      const table = ENTITY_TABLE[entity]
      // Native coordinator owns Email state under control -> interaction ->
      // outbox order. Do not take an interaction lock after this claim's outbox.
      if (table && (row.operation === 'upsert_record' || row.operation === 'reproject_record')
        && !(nativeEmailMode.enabled && nativeEmailOutboxTouchesEmail(row.payload))) {
        await client.query(
          `UPDATE ${table} SET sync_status = 'syncing', sync_error = NULL, updated_at = now() WHERE id = $1::uuid`,
          [row.aggregate_id],
        )
      }
    }
    return result.rows.map((row) => ({
      id: String(row.id), aggregateType: String(row.aggregate_type), aggregateId: String(row.aggregate_id),
      operation: row.operation, payload: row.payload,
      idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
      attempts: Number(row.attempts), lockToken: String(row.lock_token),
    } as CrmOutboxItem))
  })
}

/** Native policy pins include the complete native Users rows. The legacy
 * username/Global-ID PATCH changes that policy even when reader membership is
 * unchanged. Enabled mode leaves these jobs held; unrelated projections work.
 * Migration 0381 separately prevents activation while legacy identity work is
 * outstanding, closing claim-before-activation at the durable queue boundary.
 * Never hold this transaction across provider I/O. */
export async function mayDispatchSuiteCrmUserIdentityInPostgres(item: CrmOutboxItem): Promise<boolean> {
  if (item.operation !== 'upsert_user_identity' || item.aggregateType !== 'app_users'
    || item.payload?.localId !== item.aggregateId) throw new Error('SuiteCRM user identity outbox is invalid')
  return withTransaction(async client => {
    const mode = await lockNativeEmailPublicationModeWithClient(client)
    if (mode.enabled) return false
    const current = await client.query(`SELECT id FROM sync_outbox
      WHERE id=$1::uuid AND target_system='suitecrm' AND operation='upsert_user_identity'
        AND aggregate_type='app_users' AND aggregate_id=$2 AND status='processing'
        AND lock_token=$3 AND payload=$4::jsonb
      FOR SHARE`, [item.id,item.aggregateId,item.lockToken,JSON.stringify(item.payload)])
    if (current.rows.length !== 1) throw new Error('SuiteCRM user identity claim changed')
    return true
  })
}

function tableForAggregate(aggregateType: string) {
  const entity = aggregateType.replace(/^crm_/, '') as CrmEntity
  return ENTITY_TABLE[entity] || null
}

/** Serialize Account/Contact provider dispatch with local trash/import. No
 * control or outbox row lock is held over network I/O. A claimed stale payload
 * can never publish after its local tombstone has committed. */
export async function withVerifiedSuiteCrmRecordLifecycle<T>(item: CrmOutboxItem, publish: () => Promise<T>): Promise<T> {
  if (item.operation === 'upsert_user_identity') throw new Error('CRM record lifecycle payload is invalid')
  const payload = item.payload
  if (payload.entity !== 'organizations' && payload.entity !== 'contacts') return publish()
  if (item.aggregateType !== `crm_${payload.entity}` || item.aggregateId !== payload.localId) {
    throw new Error('CRM record lifecycle identity changed')
  }
  const accountDescriptionPatch = item.operation === 'patch_account_description'
  if (accountDescriptionPatch !== ('accountDescriptionPatch' in payload)
    || (accountDescriptionPatch && payload.entity !== 'organizations')) {
    throw new Error('CRM Account description publication scope changed')
  }
  return withTransaction(async client => {
    await lockCrmMutation(client, `crm-record-lifecycle:${payload.pipelineId}`)
    const table = ENTITY_TABLE[payload.entity]
    const current = await client.query<{ source_hash: string; reference_code: string; archived: boolean;
      description?: string | null; account_type?: string | null; workspace_organization_id?: string | null }>(`SELECT record.source_hash, record.reference_code,
      ${accountDescriptionPatch ? 'record.description, record.account_type, record.workspace_organization_id,' : ''}
      NOT (${activeCrmRecordSql('record')}) AS archived
      FROM ${table} record JOIN sync_outbox outbox
        ON outbox.id=$4::uuid AND outbox.aggregate_id=record.id::text
        AND outbox.aggregate_type=$5 AND outbox.status='processing'
        AND outbox.lock_token=$6 AND outbox.payload=$7::jsonb
        ${accountDescriptionPatch ? "AND outbox.operation='patch_account_description' AND outbox.idempotency_key=$8" : ''}
      WHERE record.id=$1::uuid AND record.pipeline_id=$2::uuid AND record.suitecrm_id=$3`,
    [item.aggregateId, payload.pipelineId, payload.suiteCrmId, item.id, item.aggregateType, item.lockToken, JSON.stringify(payload),
      ...(accountDescriptionPatch ? [item.idempotencyKey] : [])])
    const record = current.rows[0]
    if (!record || (item.operation === 'delete_record' ? !record.archived : record.archived)) {
      throw new Error('CRM record was deleted or its synchronization identity changed')
    }
    if (payload.attributes.global_id_c !== record.reference_code) throw new Error('CRM record global identity changed')
    if (accountDescriptionPatch && (record.workspace_organization_id !== null
      || record.account_type?.trim().toLowerCase() !== 'customer'
      || payload.attributes.description !== record.description
      || item.idempotencyKey !== `crm:organizations:description-v1:${item.aggregateId}:${record.source_hash}`)) {
      throw new Error('CRM Account description publication scope changed')
    }
    // Managed workspace/login identities deliberately have shared projections.
    // Their ordinary upserts remain supported; deletion must be unambiguous.
    if (item.operation === 'delete_record') {
      const bindings = await client.query<{ id: string }>(`SELECT id::text FROM ${table}
        WHERE lower(suitecrm_id)=lower($1) OR lower(reference_code)=lower($2) ORDER BY id`,
      [payload.suiteCrmId, record.reference_code])
      if (bindings.rows.length !== 1 || bindings.rows[0].id !== item.aggregateId) throw new Error('CRM record synchronization identity is ambiguous')
    }
    if (item.operation !== 'delete_record' && !item.idempotencyKey?.endsWith(`:${record.source_hash}`)) {
      throw new Error('CRM record synchronization revision changed')
    }
    return publish()
  })
}

/** Serialize native publication for a canonical local Email and retain current
 * tenant/membership read locks across the bounded provider operation. The worker
 * still rechecks the exact lease/payload and current revision on completion. */
export async function withVerifiedSuiteCrmEmailPublication<T>(item: CrmOutboxItem, publish: () => Promise<T>,
  completeShared?: (result: T) => SuiteCrmOutboxCompletion): Promise<T> {
  if (item.operation !== 'upsert_record' || item.payload.entity !== 'interactions' || item.payload.suiteCrmModule !== 'Emails') {
    throw new Error('An exact native Email publication is required')
  }
  const payload = item.payload
  return withTransaction(async client => {
    const shared = payload.sharedEmailProjection
    if (shared !== undefined) {
      if (!completeShared) throw new Error('Shared SuiteCRM Email requires completion under the publication fence')
      // The exact native receipt and App job commit before releasing the
      // singleton. A concurrent edit therefore captures the new native
      // snapshot, never the older (or empty) CAS predecessor. Take the
      // completion lock first; do not upgrade a shared singleton lock.
      const idle = await client.query(`SELECT 1 FROM crm_native_email_publication_control WHERE singleton AND NOT enabled
        AND active_operation_id IS NULL AND active_transition_id IS NULL AND active_initial_enrollment_id IS NULL FOR UPDATE`)
      if (idle.rows.length !== 1) throw new Error('Managed SuiteCRM Email authority is not idle')
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`crm-native-email:${item.aggregateId}`])
    if (shared !== undefined) {
      await verifySharedSuiteCrmEmailDispatch(client, item, payload, shared)
      const result = await publish()
      await completeSuiteCrmOutboxInTransaction(item, completeShared!(result), callback => callback(client))
      return result
    }
    const current = await client.query<{ source_hash: string }>(`SELECT interaction.source_hash FROM crm_interactions interaction
      JOIN sync_outbox outbox ON outbox.id=$3::uuid AND outbox.aggregate_id=interaction.id::text
        AND outbox.status='processing' AND outbox.lock_token=$4 AND outbox.payload=$5::jsonb
      WHERE interaction.id=$1::uuid AND interaction.pipeline_id=$2::uuid AND ${activeCrmRecordSql('interaction')}
      FOR SHARE OF interaction,outbox`, [item.aggregateId, payload.pipelineId, item.id, item.lockToken, JSON.stringify(payload)])
    const audience = await legacyReviewedEmailAudienceWithClient(client, payload.pipelineId)
    if (!payload.emailProjection || audience.fingerprint !== payload.emailProjection.audience.fingerprint
      || item.idempotencyKey !== `crm:interactions:v4:${item.aggregateId}:Emails:${current.rows[0]?.source_hash}`) {
      throw new Error('Email publication audience, lease or revision changed')
    }
    return publish()
  })
}

async function verifySharedSuiteCrmEmailDispatch(client: PoolClient, item: CrmOutboxItem, payload: SuiteCrmOutboxRecord,
  shared: SuiteCrmSharedEmailProjection) {
  const fail = () => new Error('Shared SuiteCRM Email workspace, relationships, lease or revision changed')
  const scope = await sharedSuiteCrmEmailScopeWithClient(client, payload.pipelineId)
  if (shared.version !== 1 || shared.workspaceId !== scope.workspaceId || payload.emailProjection !== undefined
    || payload.previousSuiteCrmModule !== undefined || item.aggregateType !== 'crm_interactions' || payload.localId !== item.aggregateId
    || !/^[a-f0-9]{64}(?![\s\S])/u.test(shared.sourceRevision)
    || item.idempotencyKey !== `crm:interactions:v4:${item.aggregateId}:Emails:${shared.sourceRevision}`) throw fail()
  const current = await client.query<{
    source_hash: string; primary_id: string | null; accounts: Array<string | null>;
    contacts: Array<{ contactId: string | null; accountId: string | null }>
  }>(`WITH selected AS MATERIALIZED (
      SELECT i.id,i.pipeline_id,i.source_hash,i.organization_id FROM crm_interactions i
      JOIN sync_outbox o ON o.id=$3::uuid AND o.aggregate_id=i.id::text AND o.aggregate_type='crm_interactions'
        AND o.target_system='suitecrm' AND o.operation='upsert_record' AND o.status='processing'
        AND o.lock_token=$4 AND o.payload=$5::jsonb AND o.idempotency_key=$6
      WHERE i.id=$1::uuid AND i.pipeline_id=$2::uuid AND i.suitecrm_id=$7 AND i.reference_code=$8
        AND i.suitecrm_module='Emails' AND ${activeCrmRecordSql('i')} FOR UPDATE OF i,o
    ), org_ids AS (
      SELECT s.organization_id AS id FROM selected s WHERE s.organization_id IS NOT NULL
      UNION
      SELECT r.organization_id FROM selected s JOIN crm_interaction_organizations r
        ON r.pipeline_id=s.pipeline_id AND r.interaction_id=s.id
    ), accounts AS (
      SELECT org_ids.id,o.suitecrm_id FROM org_ids LEFT JOIN crm_organizations o
        ON o.id=org_ids.id AND o.pipeline_id=$2::uuid AND ${activeCrmRecordSql('o')}
    ), contacts AS (
      SELECT c.suitecrm_id,a.suitecrm_id AS account_id FROM selected s JOIN crm_interaction_contacts r
        ON r.pipeline_id=s.pipeline_id AND r.interaction_id=s.id
      LEFT JOIN crm_contacts c ON c.pipeline_id=s.pipeline_id AND c.id=r.contact_id AND ${activeCrmRecordSql('c')}
      LEFT JOIN accounts a ON a.id=c.organization_id
    ) SELECT s.source_hash,(SELECT a.suitecrm_id FROM accounts a WHERE a.id=s.organization_id) AS primary_id,
      ARRAY(SELECT a.suitecrm_id FROM accounts a ORDER BY a.suitecrm_id COLLATE "C") AS accounts,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('contactId',c.suitecrm_id,'accountId',c.account_id)
        ORDER BY c.suitecrm_id COLLATE "C") FROM contacts c),'[]'::jsonb) AS contacts
    FROM selected s`, [item.aggregateId,payload.pipelineId,item.id,item.lockToken,JSON.stringify(payload),item.idempotencyKey,
    payload.suiteCrmId,payload.attributes.global_id_c])
  const row = current.rows[0]
  if (current.rows.length !== 1 || row.source_hash !== shared.sourceRevision
    || row.primary_id !== (payload.attributes.parent_id || null)
    || row.accounts.some(account => !account) || row.contacts.some(contact => !contact.contactId || !contact.accountId)
    || !sameSharedSuiteCrmEmailLinks(shared, { accounts: row.accounts, contacts: row.contacts.map(contact => contact.contactId), contactAccounts: row.contacts })) throw fail()
}

function sameSharedSuiteCrmEmailLinks(left: SuiteCrmSharedEmailProjection, right: {
  accounts: Array<string | null>; contacts: Array<string | null>; contactAccounts: Array<{ contactId: string | null; accountId: string | null }>
}) {
  const canonical = (value: typeof right) => ({ accounts: [...value.accounts].sort(), contacts: [...value.contacts].sort(),
    contactAccounts: value.contactAccounts.map(entry => [entry.contactId,entry.accountId]).sort() })
  return crmSourceHash(canonical(left)) === crmSourceHash(canonical(right))
}

type SuiteCrmOutboxCompletion = {
  emailProjection?: SuiteCrmEmailProjectionReadback | SuiteCrmSharedEmailProjectionReadback | null
  meetingProjection?: SuiteCrmMeetingProjectionReadback | null
  productImageProjection?: {
    action: 'disabled' | 'unchanged' | 'attached' | 'cleared'
    mediaId: string | null
  } | null
}

export async function completeSuiteCrmOutboxInPostgres(item: CrmOutboxItem, completion: SuiteCrmOutboxCompletion = {}) {
  if ('sharedEmailProjection' in item.payload && item.payload.sharedEmailProjection !== undefined) {
    throw new Error('Shared SuiteCRM Email requires completion under the publication fence')
  }
  return completeSuiteCrmOutboxInTransaction(item, completion, withTransaction)
}

async function completeSuiteCrmOutboxInTransaction(item: CrmOutboxItem, completion: SuiteCrmOutboxCompletion,
  transaction: typeof withTransaction,
) {
  const accountDescriptionPatch = item.operation === 'patch_account_description'
  if (accountDescriptionPatch !== ('accountDescriptionPatch' in item.payload)
    || (accountDescriptionPatch && item.payload.entity !== 'organizations')) {
    throw new Error('CRM Account description publication scope changed')
  }
  return transaction(async (client) => {
    // Even disabled-mode completion eventually updates pipeline_spaces, whose
    // authority trigger locks control. Acquire it before any source/outbox row
    // so a concurrent control-first lease recycle cannot deadlock completion.
    const nativeEmailMode = await lockNativeEmailPublicationModeWithClient(client)
    if (nativeEmailMode.enabled && nativeEmailOutboxTouchesEmail(item.payload)) {
      throw new Error('Native Email completion requires the publication coordinator')
    }
    await client.query("SELECT set_config('clawpilot.crm_shared_write_v1', 'on', true)")
    let emailProjectionCurrent = false
    if (item.operation === 'upsert_record' && item.payload.entity === 'interactions' && item.payload.suiteCrmModule === 'Emails') {
      const proof = completion.emailProjection
      const expected = item.payload.emailProjection
      const shared = item.payload.sharedEmailProjection
      if (shared !== undefined) {
        const idle = await client.query(`SELECT 1 FROM crm_native_email_publication_control WHERE singleton AND NOT enabled
          AND active_operation_id IS NULL AND active_transition_id IS NULL AND active_initial_enrollment_id IS NULL`)
        if (idle.rows.length !== 1) throw new Error('Managed SuiteCRM Email authority is not idle')
        const scope = await sharedSuiteCrmEmailScopeWithClient(client, item.payload.pipelineId)
        if (!proof || proof.version !== 2 || expected !== undefined || scope.workspaceId !== shared.workspaceId
          || proof.suiteCrmId !== item.payload.suiteCrmId || proof.globalId !== item.payload.attributes.global_id_c
          || !Number.isFinite(Date.parse(proof.capturedAt)) || !/^[a-f0-9]{64}(?![\s\S])/u.test(proof.snapshotFingerprint)
          || proof.sharedPublication?.version !== 1 || proof.sharedPublication.sourceRevision !== shared.sourceRevision
          || item.idempotencyKey !== `crm:interactions:v4:${item.aggregateId}:Emails:${shared.sourceRevision}`
          || !sameSharedSuiteCrmEmailLinks(shared, proof)) throw new Error('Shared SuiteCRM Email readback proof is missing or changed')
      } else {
        if (!proof || !expected || proof.version !== 1 || proof.suiteCrmId !== item.payload.suiteCrmId
          || !Number.isFinite(Date.parse(proof.capturedAt)) || proof.audience.fingerprint !== expected.audience.fingerprint
          || crmSourceHash(proof.attributes) !== crmSourceHash(item.payload.attributes)
          || crmSourceHash([...proof.contactAccounts].sort((a,b) => a.contactId.localeCompare(b.contactId)))
            !== crmSourceHash([...expected.contactAccounts].sort((a,b) => a.contactId.localeCompare(b.contactId)))
          || crmSourceHash([...proof.accounts].sort()) !== crmSourceHash([...expected.accounts].sort())
          || crmSourceHash([...proof.contacts].sort()) !== crmSourceHash([...expected.contacts].sort())
          || crmSourceHash([...proof.audience.readerSuiteCrmUserIds].sort()) !== crmSourceHash([...expected.audience.allowedSuiteCrmUserIds].sort())) {
          throw new Error('SuiteCRM Email readback proof is missing or changed')
        }
        const audience = await legacyReviewedEmailAudienceWithClient(client, item.payload.pipelineId)
        if (audience.fingerprint !== expected.audience.fingerprint) throw new Error('Email audience changed before sync completion')
      }
      const current = await client.query<{ source_hash: string }>(`SELECT source_hash FROM crm_interactions
        WHERE id=$1::uuid AND pipeline_id=$2::uuid AND suitecrm_id=$3 FOR UPDATE`,
      [item.aggregateId, item.payload.pipelineId, item.payload.suiteCrmId])
      emailProjectionCurrent = item.idempotencyKey === `crm:interactions:v4:${item.aggregateId}:Emails:${current.rows[0]?.source_hash}`
      if (emailProjectionCurrent) await client.query(`UPDATE crm_interactions SET metadata=metadata || jsonb_build_object('suiteCrmEmailProjection',$2::jsonb)
        WHERE id=$1::uuid`, [item.aggregateId, JSON.stringify(proof)])
    }
    let meetingProjectionCurrent = false
    const isMeetingProjection = item.operation === 'upsert_record' && item.payload.entity === 'meetings'
    let meetingReceipt: Record<string, unknown> | null = null
    if (isMeetingProjection) {
      const projection = completion.meetingProjection
      const prefix = `crm:meetings:v4:${item.aggregateId}:default:`
      const sourceHash = item.idempotencyKey?.startsWith(prefix) ? item.idempotencyKey.slice(prefix.length) : ''
      const attributeKeys = ['name', 'description', 'date_start', 'date_end', 'duration_hours', 'duration_minutes', 'location', 'status', 'date_modified'].sort()
      if (!projection || projection.suiteCrmId !== item.payload.suiteCrmId
        || item.aggregateType !== 'crm_meetings' || item.payload.localId !== item.aggregateId
        || !/^[a-f0-9]{64}$/.test(sourceHash)
        || !Number.isFinite(Date.parse(projection.capturedAt))
        || !projection.attributes || typeof projection.attributes !== 'object' || Array.isArray(projection.attributes)
        || Object.keys(projection.attributes).sort().join(',') !== attributeKeys.join(',')
        || Object.values(projection.attributes).some(value => typeof value !== 'string')) {
        throw new Error('SuiteCRM meeting projection receipt is invalid')
      }
      const verifiedReceipt = { version: 1, outboxId: item.id, suiteCrmId: projection.suiteCrmId,
        sourceHash, capturedAt: projection.capturedAt, attributes: projection.attributes }
      if (Buffer.byteLength(JSON.stringify(verifiedReceipt), 'utf8') > 200_000) {
        throw new Error('SuiteCRM meeting projection receipt is invalid')
      }
      const current = await client.query<{ source_hash: string }>(
        // Match reverse staging's meeting-before-receipt lock order.
        `SELECT source_hash FROM crm_meetings
         WHERE id = $1::uuid AND pipeline_id = $2::uuid AND suitecrm_id = $3
         FOR UPDATE`,
        [item.aggregateId, item.payload.pipelineId, item.payload.suiteCrmId],
      )
      meetingProjectionCurrent = current.rows[0]?.source_hash === sourceHash
      if (meetingProjectionCurrent) {
        meetingReceipt = verifiedReceipt
      }
    }
    const completed = await client.query(
      `UPDATE sync_outbox SET status = 'succeeded', processed_at = now(), last_error = NULL,
       locked_at = NULL, lock_token = NULL, updated_at = now()
       WHERE id = $1::uuid AND status = 'processing' AND lock_token = $2
         AND ${nativeEmailOutboxUnresolvedGuardSql()}
         AND (NOT $3::boolean OR (
           target_system = 'suitecrm' AND aggregate_type = $4 AND aggregate_id = $5
           AND operation = $8 AND idempotency_key = $6 AND payload = $7::jsonb
         ))
       RETURNING aggregate_type, aggregate_id`,
      [item.id, item.lockToken, isMeetingProjection || ('emailProjection' in item.payload && Boolean(item.payload.emailProjection))
        || ('sharedEmailProjection' in item.payload && Boolean(item.payload.sharedEmailProjection))
        || (item.operation !== 'upsert_user_identity' && ['organizations','contacts'].includes(item.payload.entity)), item.aggregateType, item.aggregateId,
        item.idempotencyKey, JSON.stringify(item.payload), item.operation],
    )
    if (!completed.rows[0]) throw new Error('SuiteCRM outbox lease or projection identity was lost')
    if (meetingReceipt) {
      // Exact successful durable payload/lease/current revision, never caller-
      // supplied meeting metadata. A newer local revision cannot inherit it.
      await client.query(
        `UPDATE sync_outbox SET payload = payload || jsonb_build_object('suiteCrmMeetingProjection', $2::jsonb)
         WHERE id = $1::uuid AND status = 'succeeded'`,
        [item.id, JSON.stringify(meetingReceipt)],
      )
    }
    if (
      item.operation !== 'upsert_user_identity'
      && item.payload.entity === 'products'
      && item.payload.productImage !== undefined
      && completion.productImageProjection
    ) {
      const context = await client.query<{
        organization_id: string
        product_reference_code: string
      }>(
        `SELECT pipeline.workspace_organization_id::text AS organization_id,
           product.reference_code AS product_reference_code
         FROM crm_products product
         JOIN pipeline_spaces pipeline
           ON pipeline.id = product.pipeline_id
          AND pipeline.workspace_organization_id IS NOT NULL
         WHERE product.id = $1::uuid
           AND product.pipeline_id = $2::uuid
         LIMIT 1`,
        [item.aggregateId, item.payload.pipelineId],
      )
      const resultContext = context.rows[0]
      if (!resultContext) {
        throw new Error('SuiteCRM Product image projection result context was not found')
      }
      await recordAuditEvent({
        actor: 'system',
        subject: 'system',
        isSystem: true,
        eventType: 'crm.product_image.suitecrm_native_projection_completed',
        aggregateType: 'crm_product',
        aggregateId: item.aggregateId,
        organizationId: resultContext.organization_id,
        eventKey: `crm-product-image-suitecrm-native-result:${item.id}:${item.attempts}`,
        payload: {
          pipelineId: item.payload.pipelineId,
          productId: item.aggregateId,
          productReferenceCode: resultContext.product_reference_code,
          suiteCrmId: item.payload.suiteCrmId,
          imageContentSha256: item.payload.productImage?.contentSha256 || null,
          projectionRequired:
            item.payload.productImageProjectionRequired === true,
          action: completion.productImageProjection.action,
          mediaId: completion.productImageProjection.mediaId,
          outboxId: item.id,
          outboxIdempotencyKey: item.idempotencyKey,
          outboxAttempt: item.attempts,
        },
      }, client)
    }
    const table = tableForAggregate(item.aggregateType)
    if (table && (item.operation === 'upsert_record' || item.operation === 'reproject_record' || accountDescriptionPatch)
      && (item.payload.entity !== 'meetings' || meetingProjectionCurrent)
      && (!(item.payload.entity === 'interactions' && item.payload.suiteCrmModule === 'Emails') || emailProjectionCurrent)) {
      await client.query(
        `UPDATE ${table} SET sync_status = 'synced', sync_error = NULL, suitecrm_synced_at = now(), updated_at = now() WHERE id = $1::uuid
          AND ${activeCrmRecordSql(table)}
          ${accountDescriptionPatch
    ? "AND pipeline_id=$2::uuid AND suitecrm_id=$3 AND $4 = concat('crm:organizations:description-v1:', id::text, ':', source_hash)"
    : item.payload.entity === 'organizations' || item.payload.entity === 'contacts'
      ? 'AND pipeline_id=$2::uuid AND suitecrm_id=$3 AND $4 = concat(\'crm:\', $5::text, \':v4:\', id::text, \':default:\', source_hash)' : ''}`,
        accountDescriptionPatch ? [item.aggregateId,item.payload.pipelineId,item.payload.suiteCrmId,item.idempotencyKey]
          : item.payload.entity === 'organizations' || item.payload.entity === 'contacts'
          ? [item.aggregateId,item.payload.pipelineId,item.payload.suiteCrmId,item.idempotencyKey,item.payload.entity] : [item.aggregateId],
      )
      await client.query(
        `UPDATE pipeline_spaces SET crm_last_synced_at = now(), updated_at = now()
         WHERE id = (SELECT pipeline_id FROM ${table} WHERE id = $1::uuid)`,
        [item.aggregateId],
      )
    } else if (item.operation === 'delete_record') {
      await client.query(
        `UPDATE pipeline_spaces SET crm_last_synced_at = now(), updated_at = now() WHERE id = $1::uuid`,
        [item.payload.pipelineId],
      )
    }
  })
}

export async function failSuiteCrmOutboxInPostgres(input: { item: CrmOutboxItem; error: string; maxAttempts?: number }) {
  const { item } = input
  const maxAttempts = Math.max(1, Math.min(Math.trunc(Number(input.maxAttempts) || 8), 20))
  const message = clean(input.error).slice(0, 500) || 'SuiteCRM synchronization failed'
  const accountDescriptionPatch = item.operation === 'patch_account_description'
  const hasAccountDescriptionMarker = Boolean(item.payload && typeof item.payload === 'object' && 'accountDescriptionPatch' in item.payload)
  return withTransaction(async (client) => {
    const nativeEmailMode = await lockNativeEmailPublicationModeWithClient(client)
    await client.query("SELECT set_config('clawpilot.crm_shared_write_v1', 'on', true)")
    const dead = item.attempts >= maxAttempts
    const result = await client.query<{ status: 'failed' | 'dead' }>(
      `UPDATE sync_outbox SET status = $3, last_error = $4,
       available_at = CASE WHEN $3 = 'failed' THEN now() + (LEAST(300, power(2, GREATEST(attempts, 1)))::text || ' seconds')::interval ELSE available_at END,
       processed_at = CASE WHEN $3 = 'dead' THEN now() ELSE NULL END,
       locked_at = NULL, lock_token = NULL, updated_at = now()
       WHERE id = $1::uuid AND status = 'processing' AND lock_token = $2
         ${accountDescriptionPatch ? "AND operation='patch_account_description'" : ''}
         AND ${nativeEmailOutboxUnresolvedGuardSql()} RETURNING status`,
      [item.id, item.lockToken, dead ? 'dead' : 'failed', message],
    )
    if (!result.rows[0]) throw new Error('SuiteCRM outbox lease was lost')
    const table = tableForAggregate(item.aggregateType)
    if (table && accountDescriptionPatch === hasAccountDescriptionMarker
      && (item.operation === 'upsert_record' || item.operation === 'reproject_record'
        || (accountDescriptionPatch && item.payload?.entity === 'organizations'))
      && !(nativeEmailMode.enabled && nativeEmailOutboxTouchesEmail(item.payload))) {
      await client.query(
        `UPDATE ${table}
         SET sync_status = $3, sync_error = $2, updated_at = now()
         WHERE id = $1::uuid ${accountDescriptionPatch
    ? `AND ${activeCrmRecordSql(table)} AND pipeline_id=$4::uuid AND suitecrm_id=$5
       AND $6 = concat('crm:organizations:description-v1:', id::text, ':', source_hash)` : ''}`,
        [item.aggregateId, message, dead ? 'failed' : 'pending', ...(accountDescriptionPatch
          ? [item.payload.pipelineId, item.payload.suiteCrmId, item.idempotencyKey] : [])],
      )
    }
    return result.rows[0].status
  })
}

export async function writeSuiteCrmWorkerHeartbeat(input: Record<string, unknown>) {
  await query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('crm.outbox.worker.heartbeat', $1::jsonb, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [JSON.stringify({ ...input, checkedAt: new Date().toISOString() })],
  )
}

export async function readSuiteCrmWorkerHeartbeat() {
  const result = await query<{ value: Record<string, unknown> }>(
    "SELECT value FROM app_settings WHERE key = 'crm.outbox.worker.heartbeat' LIMIT 1",
  )
  return result.rows[0]?.value || null
}

export async function readCrmWorkbookProjectionContext(pipelineId: string) {
  const result = await query<{ id: string; sheet_id: string; owner_email: string }>(
    `SELECT id::text, sheet_id, owner_email
     FROM pipeline_spaces
     WHERE id = $1::uuid AND sync_enabled = true AND sheet_id IS NOT NULL
     LIMIT 1`,
    [pipelineId],
  )
  const row = result.rows[0]
  return row ? { pipelineId: row.id, sheetId: row.sheet_id, ownerEmail: row.owner_email } : null
}

export async function readCrmWorkbookProjectionReadiness(pipelineId: string) {
  const result = await query<{
    unresolved: string
    import_status: string | null
    managed_workbook_ready: boolean
  }>(
    `SELECT
       (
         SELECT count(*)::text
         FROM sync_outbox
         WHERE target_system = 'suitecrm'
           AND payload->>'pipelineId' = $1::text
           AND status <> 'succeeded'
       ) AS unresolved,
       (
         SELECT status
         FROM crm_sync_runs
         WHERE pipeline_id = $1::uuid AND direction = 'sheet_to_crm'
         ORDER BY started_at DESC, id DESC
         LIMIT 1
       ) AS import_status,
       EXISTS (
         SELECT 1 FROM pipeline_spaces pipeline
         WHERE pipeline.id = $1::uuid
           AND pipeline.provisioning_status = 'ready'
           AND pipeline.sync_enabled = true
           AND pipeline.sheet_id IS NOT NULL
           AND pipeline.sheet_id = pipeline.provisioning_sheet_id
           AND pipeline.provisioning_completed_at IS NOT NULL
           AND pipeline.drive_folder_id IS NOT NULL
           AND pipeline.google_service_account_email IS NOT NULL
           AND pipeline.google_shared_drive_id IS NOT NULL
       ) AS managed_workbook_ready`,
    [pipelineId],
  )
  const row = result.rows[0]
  const unresolved = Number(row?.unresolved || 0)
  const importStatus = row?.import_status || null
  // A newly verified app-owned workbook has no legacy Sheet data to import.
  // Once an import has been attempted, its existing reconciliation gate still
  // applies: failed/running imports must not be overwritten by a projection.
  const sourceReady = importStatus === 'succeeded'
    || (importStatus === null && row?.managed_workbook_ready === true)
  return {
    ready: unresolved === 0 && sourceReady,
    unresolved,
    importStatus,
  }
}

export async function beginCrmSyncRun(input: {
  pipelineId: string
  direction: 'sheet_to_crm' | 'crm_to_sheet' | 'reconcile'
  sourceSystem: string
  targetSystem: string
  actorEmail: string
}) {
  const result = await query<{ id: string }>(
    `INSERT INTO crm_sync_runs (pipeline_id, direction, source_system, target_system, started_by)
     VALUES ($1::uuid, $2, $3, $4, $5) RETURNING id::text`,
    [input.pipelineId, input.direction, input.sourceSystem, input.targetSystem, input.actorEmail],
  )
  return result.rows[0].id
}

export async function finishCrmSyncRun(input: {
  id: string
  status: 'succeeded' | 'failed'
  counts?: Record<string, number>
  error?: string | null
}) {
  await query(
    `UPDATE crm_sync_runs SET status = $2, counts = $3::jsonb, error = $4, finished_at = now()
     WHERE id = $1::uuid AND status = 'running'`,
    [input.id, input.status, JSON.stringify(input.counts || {}), nullable(input.error)?.slice(0, 1000) || null],
  )
}
