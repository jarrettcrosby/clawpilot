const DEFAULT_ARCHIVE_EMAIL = 'archive@eigenracing.com'
export const CRM_EMAIL_PATTERN = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)+$/i

export function ordinaryGmailArchiveAddress(): string {
  const configured = String(process.env.CLAWPILOT_ARCHIVE_EMAIL || '').trim().toLowerCase()
  return CRM_EMAIL_PATTERN.test(configured) ? configured : DEFAULT_ARCHIVE_EMAIL
}

/**
 * Exact-email CRM participant lookup shared by automatic communication intake.
 * Parameters are $1: eligible owned pipeline UUIDs and $2: normalized emails.
 *
 * QuickBooks customer synchronization can mirror the same person into an
 * accounting workspace. That projection is not a second independent CRM
 * relationship. Prefer a real CRM record for that same email only when the
 * accounting provenance and durable provider link both agree. A standalone
 * QuickBooks contact remains eligible, and any explicit adoption/source marker
 * makes the record ordinary CRM evidence again. Explicit reference routing does
 * not use this automatic-lookup policy.
 */
export function crmParticipantEmailCandidatesSql(): string {
  return participantCandidatesSql('$1::uuid[]', '$2::text[]')
}

// SQL expressions here are fixed by the two callers, never request values.
function participantCandidatesSql(pipelines: string, emails: string): string {
  return `WITH participant_candidates AS (
    SELECT contact.id::text, contact.pipeline_id::text,
      contact.organization_id::text, contact.reference_code,
      lower(btrim(contact.email)) AS email, 'contacts'::text AS entity,
      COALESCE(
        contact.source_payload->>'provider' = 'quickbooks'
        AND COALESCE(btrim(contact.source_payload->>'source'), '') = ''
        AND contact.source_payload - ARRAY['provider', 'customerId', 'customer']::text[] = '{}'::jsonb
        AND COALESCE(btrim(contact.source_payload->>'customerId'), '') <> ''
        AND contact.source_payload->'customer'->>'Id' = contact.source_payload->>'customerId'
        AND EXISTS (
          SELECT 1 FROM quickbooks_crm_links accounting_link
          JOIN pipeline_spaces accounting_pipeline
            ON accounting_pipeline.id = accounting_link.pipeline_id
            AND accounting_pipeline.workspace_organization_id = accounting_link.organization_id
          WHERE accounting_link.pipeline_id = contact.pipeline_id
            AND accounting_link.crm_record_id = contact.id
            AND accounting_link.crm_entity_type = 'contact'
            AND accounting_link.provider_entity_type = 'customer'
            AND accounting_link.provider_entity_id = contact.source_payload->>'customerId'
        ), false
      ) AS accounting_mirror
    FROM crm_contacts contact
    WHERE contact.pipeline_id = ANY(${pipelines})
      AND lower(btrim(contact.email)) = ANY(${emails})
      AND COALESCE(lower(contact.source_payload->>'archived'), 'false') NOT IN ('true', '1', 'yes')
    UNION ALL
    SELECT lead.id::text, lead.pipeline_id::text, lead.organization_id::text,
      lead.reference_code, lower(btrim(lead.email)) AS email,
      'leads'::text AS entity, false AS accounting_mirror
    FROM crm_leads lead
    WHERE lead.pipeline_id = ANY(${pipelines})
      AND lower(btrim(lead.email)) = ANY(${emails})
      AND COALESCE(lower(lead.source_payload->>'archived'), 'false') NOT IN ('true', '1', 'yes')
  )
  SELECT candidate.id, candidate.pipeline_id, candidate.organization_id,
    candidate.reference_code, candidate.email, candidate.entity
  FROM participant_candidates candidate
  WHERE NOT candidate.accounting_mirror OR NOT EXISTS (
    SELECT 1 FROM participant_candidates crm_candidate
    WHERE crm_candidate.email = candidate.email AND NOT crm_candidate.accounting_mirror
  )
  ORDER BY candidate.reference_code ASC
  LIMIT 101`
}

/**
 * The poller caches mail in the owner's default pipeline, independently of
 * where an actual participant routes. Only an explicit exact-contact lookup
 * may follow that intake. Return IDs, never a general cross-workspace listing.
 * $1 owner, $2 target, $3 active workspace, $4 mailbox, $5 exact address,
 * $6 optional message IDs, $7 connection, $8 archive address.
 */
export function lateContactGmailAdmissionSql(lock = false): string {
  return `WITH eligible AS MATERIALIZED (
    SELECT pipeline.id, pipeline.workspace_organization_id, pipeline.is_default
    FROM pipeline_spaces pipeline
    JOIN app_user_organization_memberships member ON member.organization_id=pipeline.workspace_organization_id
      AND member.user_email=pipeline.owner_email AND member.status='active'
    WHERE pipeline.owner_email=$1 AND NOT pipeline.reference_access_disabled
    ORDER BY pipeline.id ${lock ? 'FOR SHARE OF pipeline, member' : ''}
  ), intake AS (
    SELECT message.id, message.received_at, message.external_message_id, message.canonical_source_id,
      message.interaction_id, message.raw_metadata->'emailAddressHeaders' AS headers,
      message.raw_metadata->'labelIds' ? 'SENT' AS sent, lower(btrim(binding.account_email)) AS account
    FROM crm_inbound_messages message
    JOIN eligible origin ON origin.id=message.pipeline_id
      AND (origin.workspace_organization_id=$3::uuid OR origin.is_default)
    JOIN eligible target ON target.id=$2::uuid AND target.workspace_organization_id=$3::uuid
    JOIN crm_email_mailbox_bindings binding ON binding.owner_email=message.owner_email
      AND binding.mailbox_id=message.mailbox_id AND binding.connection_id=$7
    JOIN user_maton_connections connection ON connection.owner_email=binding.owner_email
      AND connection.connection_id=binding.connection_id AND connection.app='google-mail'
      AND connection.source='maton' AND connection.status='ACTIVE' AND connection.is_selected
      AND lower(btrim(connection.account_email))=lower(btrim(binding.account_email))
      AND COALESCE((to_jsonb(connection)->>'remote_updated_at')::timestamptz,'-infinity')<=binding.verified_at
    JOIN crm_email_sources source ON source.id=message.canonical_source_id
      AND source.mailbox_id=message.mailbox_id AND source.owner_email=message.owner_email
      AND source.provider_message_id=message.external_message_id AND source.provider_thread_id=message.external_thread_id
      AND source.intake_pipeline_id=origin.id AND source.intake_workspace_id=origin.workspace_organization_id
      AND source.observed_connection_id=binding.connection_id
      AND source.observed_account_email=lower(btrim(binding.account_email))
    WHERE message.owner_email=$1 AND message.mailbox_id=$4::uuid
      AND (cardinality($6::text[])=0 OR message.external_message_id=ANY($6::text[]))
      AND message.raw_metadata->>'provider'='gmail' AND message.raw_metadata->>'identityStatus'='verified'
      AND NOT (message.raw_metadata ?| ARRAY['legacyAdoption','reviewedIntakeScope'])
      AND message.raw_metadata->'intakeProvenance'=source.provenance
      AND source.evidence_hash=source.provenance->>'evidenceHash'
      AND message.raw_metadata->'emailAddressHeaders'=source.evidence->'emailAddressHeaders'
      AND message.raw_metadata#>>'{emailAddressHeaders,version}'='1'
      AND jsonb_array_length(CASE WHEN jsonb_typeof(message.raw_metadata#>'{emailAddressHeaders,from}')='array'
        THEN message.raw_metadata#>'{emailAddressHeaders,from}' ELSE '[]'::jsonb END)=1
      AND jsonb_typeof(message.raw_metadata->'labelIds')='array'
      AND NOT (message.raw_metadata->'labelIds' ?| ARRAY['DRAFT','TRASH','SPAM'])
      AND message.raw_metadata->>'archiveIntake'='false' AND cardinality(message.marker_references)=0
  ), matching AS (
    SELECT intake.*, addresses.emails
    FROM intake
    CROSS JOIN LATERAL (
      SELECT ARRAY(SELECT DISTINCT lower(btrim(entry->>'address')) AS addr
        FROM unnest(ARRAY['from','to','cc','bcc']) kind
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(headers->kind)='array'
          THEN headers->kind ELSE '[]'::jsonb END) entry
        WHERE lower(btrim(entry->>'address')) NOT IN ($1, account, $8)
          AND NOT (sent AND lower(btrim(entry->>'address'))=lower(btrim(headers#>>'{from,0,address}')))
          AND NOT EXISTS (SELECT 1 FROM organization_communication_bindings alias
            WHERE alias.credential_owner_email=$1 AND alias.maton_connection_id=$7 AND alias.app='google-mail'
              AND alias.status='active' AND alias.verified_at IS NOT NULL
              AND lower(btrim(entry->>'address')) IN (lower(btrim(alias.account_email)),lower(btrim(alias.identity_email))))
      ) AS emails
    ) addresses
    WHERE $5::text<>'' AND $5=ANY(addresses.emails)
  )
  SELECT matching.id, contacts.ids
  FROM matching
  CROSS JOIN LATERAL (
    SELECT array_agg(found.id::uuid) AS ids
    FROM (${participantCandidatesSql('ARRAY(SELECT id FROM eligible)', 'matching.emails')}) found
    LEFT JOIN crm_organizations company ON company.id=found.organization_id::uuid AND company.pipeline_id=found.pipeline_id::uuid
    HAVING count(*) BETWEEN 1 AND 100 AND count(*)=count(DISTINCT found.email)
      AND bool_and(found.pipeline_id=$2::uuid::text AND found.entity='contacts')
      AND count(*) FILTER (WHERE found.email=$5 AND found.reference_code IS NOT NULL AND company.reference_code IS NOT NULL
        AND COALESCE(lower(company.source_payload->>'archived'),'false') NOT IN ('true','1','yes'))=1
  ) contacts
  WHERE NOT EXISTS (
    SELECT 1 FROM crm_interactions existing JOIN pipeline_spaces space ON space.id=existing.pipeline_id
    WHERE space.owner_email=$1 AND (existing.canonical_source_id=matching.canonical_source_id
      OR lower(btrim(existing.provider_message_id))=lower(matching.external_message_id))
      AND (existing.pipeline_id<>$2::uuid OR existing.canonical_source_id IS DISTINCT FROM matching.canonical_source_id
        OR existing.id IS DISTINCT FROM matching.interaction_id)
  ) AND (matching.interaction_id IS NULL OR EXISTS (
    SELECT 1 FROM crm_interactions existing WHERE existing.id=matching.interaction_id
      AND existing.pipeline_id=$2::uuid AND existing.canonical_source_id=matching.canonical_source_id
      AND existing.provider_message_id=matching.external_message_id
  ))
  ORDER BY matching.received_at DESC, matching.external_message_id LIMIT 25`
}

/** Choose one primary contact without dropping the remaining participants.
 * Commercial account type, not the hierarchy relationship, identifies a customer. */
export function orderOrdinarySharedGmailContacts<T extends { organizationId: string; email: string; referenceCode: string }>(
  targets: readonly T[], accountTypes: ReadonlyMap<string, string | null>, senderEmail: string,
): T[] {
  const customer = (target: T) => accountTypes.get(target.organizationId)?.trim().toLowerCase() === 'customer'
  return [...targets].sort((left, right) => (
    Number(customer(right)) - Number(customer(left))
    || Number(right.email.toLowerCase() === senderEmail.toLowerCase())
      - Number(left.email.toLowerCase() === senderEmail.toLowerCase())
    || left.referenceCode.localeCompare(right.referenceCode)
  ))
}
