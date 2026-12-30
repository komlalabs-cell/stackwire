import { randomUUID } from 'node:crypto';
import type { DbClient } from '../db/client.js';
import { projectSchemaName, quoteIdent } from './identifiers.js';

export interface BlueprintColumn {
  name: string;
  type: 'text' | 'integer' | 'numeric' | 'boolean' | 'timestamp' | 'jsonb' | 'uuid';
  nullable?: boolean;
}

export interface BlueprintTable {
  name: string;
  columns: BlueprintColumn[];
  policy: {
    selectRule: 'public' | 'authenticated' | 'owner' | 'service_only';
    insertRule: 'public' | 'authenticated' | 'owner' | 'service_only';
    updateRule: 'public' | 'authenticated' | 'owner' | 'service_only';
    deleteRule: 'public' | 'authenticated' | 'owner' | 'service_only';
    ownerColumn: string;
  };
}

export interface BlueprintDef {
  slug: string;
  name: string;
  description: string;
  tables: BlueprintTable[];
}

const PG_TYPE_MAP: Record<BlueprintColumn['type'], string> = {
  text: 'TEXT',
  integer: 'INTEGER',
  numeric: 'NUMERIC',
  boolean: 'BOOLEAN',
  timestamp: 'TIMESTAMPTZ',
  jsonb: 'JSONB',
  uuid: 'UUID',
};

function privateTable(name:string, fields:Record<string,BlueprintColumn['type']>, required:string[]=[]):BlueprintTable {
  return {
    name, columns:Object.entries(fields).map(([name,type])=>({name,type,nullable:!required.includes(name)})),
    policy:{selectRule:'service_only',insertRule:'service_only',updateRule:'service_only',deleteRule:'service_only',ownerColumn:'user_id'}
  };
}

export const BLUEPRINTS: BlueprintDef[] = [
  {
    slug: 'cbt', name:'Timed CBT answer sheets',
    description:'Preassign a user, answer key, revision 0 and time window. Resume and submit via /v1/cbt/attempts/:id.',
    tables:[privateTable('sw_exam_attempts',{
      exam_id:'uuid',user_id:'uuid',opens_at:'timestamp',deadline:'timestamp',answer_key:'jsonb',
      revision:'integer',answers:'jsonb',submitted_at:'timestamp',receipt:'uuid',score:'integer'
    },['exam_id','user_id','opens_at','deadline','answer_key','revision'])]
  },
  {
    slug:'dating', name:'Private matches and safety',
    description:'Service-managed consent, blocks and abuse reports. Enforce mutual consent in your trusted application.',
    tables:[
      privateTable('match_decisions',{user_id:'uuid',peer_id:'uuid',decision:'text'},['user_id','peer_id','decision']),
      privateTable('member_blocks',{user_id:'uuid',peer_id:'uuid'},['user_id','peer_id']),
      privateTable('safety_reports',{user_id:'uuid',peer_id:'uuid',reason:'text',status:'text'})
    ]
  },
  {
    slug:'classifieds', name:'Classifieds moderation',
    description:'Private moderation queue and seller contacts. Only publish reviewed fields from the server.',
    tables:[privateTable('listing_reviews',{user_id:'uuid',title:'text',description:'text',price:'numeric',state:'text'}),
      privateTable('seller_contacts',{user_id:'uuid',contact:'text',verified:'boolean'})]
  },
  {
    slug: 'lms',
    name: 'Coaching LMS & CBT Exams',
    description: 'Courses, lessons, student enrollments, CBT exams, and score submissions with safe RLS.',
    tables: [
      {
        name: 'courses',
        columns: [
          { name: 'title', type: 'text', nullable: false },
          { name: 'slug', type: 'text' },
          { name: 'description', type: 'text' },
          { name: 'price', type: 'numeric' },
          { name: 'is_published', type: 'boolean' },
        ],
        policy: { selectRule: 'public', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'lessons',
        columns: [
          { name: 'course_id', type: 'uuid' },
          { name: 'title', type: 'text', nullable: false },
          { name: 'video_url', type: 'text' },
          { name: 'notes_url', type: 'text' },
          { name: 'sort_order', type: 'integer' },
        ],
        policy: { selectRule: 'authenticated', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'enrollments',
        columns: [
          { name: 'user_id', type: 'uuid' },
          { name: 'course_id', type: 'uuid' },
          { name: 'status', type: 'text' },
          { name: 'progress_pct', type: 'integer' },
        ],
        policy: { selectRule: 'owner', insertRule: 'service_only', updateRule: 'owner', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'cbt_exams',
        columns: [
          { name: 'course_id', type: 'uuid' },
          { name: 'title', type: 'text', nullable: false },
          { name: 'duration_minutes', type: 'integer' },
          { name: 'questions', type: 'jsonb' },
          { name: 'is_active', type: 'boolean' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'cbt_submissions',
        columns: [
          { name: 'exam_id', type: 'uuid' },
          { name: 'user_id', type: 'uuid' },
          { name: 'answers', type: 'jsonb' },
          { name: 'score', type: 'numeric' },
          { name: 'submitted_at', type: 'timestamp' },
        ],
        policy: { selectRule: 'owner', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'erp',
    name: 'Business & School ERP',
    description: 'Students/clients, staff, invoices, attendance logs, and inventory tracking.',
    tables: [
      privateTable('erp_expenses',{user_id:'uuid',category:'text',amount:'numeric',currency:'text',receipt_path:'text',status:'text'}),
      {
        name: 'erp_students',
        columns: [
          { name: 'full_name', type: 'text', nullable: false },
          { name: 'email', type: 'text' },
          { name: 'phone', type: 'text' },
          { name: 'batch', type: 'text' },
          { name: 'status', type: 'text' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'erp_staff',
        columns: [
          { name: 'full_name', type: 'text', nullable: false },
          { name: 'role', type: 'text' },
          { name: 'email', type: 'text' },
          { name: 'salary', type: 'numeric' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'erp_invoices',
        columns: [
          { name: 'invoice_no', type: 'text', nullable: false },
          { name: 'customer_name', type: 'text' },
          { name: 'amount', type: 'numeric' },
          { name: 'currency', type: 'text' },
          { name: 'status', type: 'text' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'erp_attendance',
        columns: [
          { name: 'person_id', type: 'uuid' },
          { name: 'record_date', type: 'text' },
          { name: 'status', type: 'text' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'erp_inventory',
        columns: [
          { name: 'sku', type: 'text', nullable: false },
          { name: 'item_name', type: 'text' },
          { name: 'quantity', type: 'integer' },
          { name: 'unit_price', type: 'numeric' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'store',
    name: 'E-Commerce & Classifieds',
    description: 'Catalog items, customer orders, buyers, and reviews ready for storefront apps.',
    tables: [
      privateTable('payment_events',{order_id:'uuid',provider_event:'text',amount:'numeric',status:'text'}),
      {
        name: 'catalog_items',
        columns: [
          { name: 'title', type: 'text', nullable: false },
          { name: 'category', type: 'text' },
          { name: 'price', type: 'numeric' },
          { name: 'currency', type: 'text' },
          { name: 'image_url', type: 'text' },
          { name: 'is_active', type: 'boolean' },
        ],
        policy: { selectRule: 'public', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'store_orders',
        columns: [
          { name: 'user_id', type: 'uuid' },
          { name: 'items', type: 'jsonb' },
          { name: 'total_amount', type: 'numeric' },
          { name: 'status', type: 'text' },
          { name: 'payment_ref', type: 'text' },
        ],
        policy: { selectRule: 'owner', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'item_reviews',
        columns: [
          { name: 'item_id', type: 'uuid' },
          { name: 'user_id', type: 'uuid' },
          { name: 'rating', type: 'integer' },
          { name: 'comment', type: 'text' },
        ],
        policy: { selectRule: 'public', insertRule: 'authenticated', updateRule: 'owner', deleteRule: 'owner', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'chat',
    name: 'Realtime Chat & Messaging',
    description: 'Chat rooms, persistent messages, and member access tables.',
    tables: [
      {
        name: 'chat_rooms',
        columns: [
          { name: 'name', type: 'text', nullable: false },
          { name: 'is_group', type: 'boolean' },
          { name: 'created_by', type: 'uuid' },
        ],
        policy: { selectRule: 'authenticated', insertRule: 'authenticated', updateRule: 'owner', deleteRule: 'owner', ownerColumn: 'created_by' },
      },
      {
        name: 'chat_messages',
        columns: [
          { name: 'room_id', type: 'uuid' },
          { name: 'user_id', type: 'uuid' },
          { name: 'body', type: 'text', nullable: false },
          { name: 'attachments', type: 'jsonb' },
        ],
        policy: { selectRule: 'authenticated', insertRule: 'owner', updateRule: 'owner', deleteRule: 'owner', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'quiz',
    name: 'Weekly Quiz & Leaderboard',
    description: '18+ constituency quiz rounds, MCQ questions with images, participants, and submissions (answer keys locked).',
    tables: [
      {
        name: 'quiz_rounds',
        columns: [
          { name: 'title', type: 'text', nullable: false },
          { name: 'week_number', type: 'integer' },
          { name: 'banner_url', type: 'text' },
          { name: 'starts_at', type: 'timestamp' },
          { name: 'ends_at', type: 'timestamp' },
          { name: 'is_active', type: 'boolean' },
        ],
        policy: { selectRule: 'public', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'quiz_questions',
        columns: [
          { name: 'round_id', type: 'uuid' },
          { name: 'question_text', type: 'text', nullable: false },
          { name: 'image_url', type: 'text' },
          { name: 'options', type: 'jsonb' },
          { name: 'sort_order', type: 'integer' },
        ],
        policy: { selectRule: 'public', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'quiz_answer_keys',
        columns: [
          { name: 'question_id', type: 'uuid' },
          { name: 'correct_option', type: 'text', nullable: false },
        ],
        policy: { selectRule: 'service_only', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'quiz_participants',
        columns: [
          { name: 'full_name', type: 'text', nullable: false },
          { name: 'phone', type: 'text' },
          { name: 'email', type: 'text' },
          { name: 'constituency', type: 'text' },
          { name: 'is_18_plus', type: 'boolean' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'public', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'quiz_submissions',
        columns: [
          { name: 'round_id', type: 'uuid' },
          { name: 'participant_id', type: 'uuid' },
          { name: 'answers', type: 'jsonb' },
          { name: 'score', type: 'integer' },
          { name: 'time_taken_sec', type: 'integer' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'booking',
    name: 'Appointments & Booking',
    description: 'Services, staff/providers, available slots, bookings, and client feedback.',
    tables: [
      {
        name: 'booking_services',
        columns: [
          { name: 'name', type: 'text', nullable: false },
          { name: 'duration_minutes', type: 'integer' },
          { name: 'price', type: 'numeric' },
          { name: 'is_active', type: 'boolean' },
        ],
        policy: { selectRule: 'public', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'booking_providers',
        columns: [
          { name: 'full_name', type: 'text', nullable: false },
          { name: 'specialty', type: 'text' },
          { name: 'photo_url', type: 'text' },
        ],
        policy: { selectRule: 'public', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'appointments',
        columns: [
          { name: 'service_id', type: 'uuid' },
          { name: 'provider_id', type: 'uuid' },
          { name: 'customer_name', type: 'text', nullable: false },
          { name: 'customer_phone', type: 'text' },
          { name: 'scheduled_at', type: 'timestamp' },
          { name: 'status', type: 'text' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'public', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'crm',
    name: 'Sales CRM & Tickets',
    description: 'Leads, follow-up notes, pipelines, and customer support tickets.',
    tables: [
      {
        name: 'crm_leads',
        columns: [
          { name: 'full_name', type: 'text', nullable: false },
          { name: 'email', type: 'text' },
          { name: 'phone', type: 'text' },
          { name: 'source', type: 'text' },
          { name: 'stage', type: 'text' },
          { name: 'notes', type: 'text' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'public', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'crm_tickets',
        columns: [
          { name: 'subject', type: 'text', nullable: false },
          { name: 'message', type: 'text' },
          { name: 'customer_email', type: 'text' },
          { name: 'status', type: 'text' },
          { name: 'priority', type: 'text' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'public', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'blog',
    name: 'Blog, News & CMS',
    description: 'Articles, categories, reader comments, and newsletter subscribers.',
    tables: [
      {
        name: 'blog_posts',
        columns: [
          { name: 'title', type: 'text', nullable: false },
          { name: 'slug', type: 'text' },
          { name: 'excerpt', type: 'text' },
          { name: 'body', type: 'text' },
          { name: 'cover_url', type: 'text' },
          { name: 'is_published', type: 'boolean' },
        ],
        policy: { selectRule: 'public', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'blog_comments',
        columns: [
          { name: 'post_id', type: 'uuid' },
          { name: 'author_name', type: 'text', nullable: false },
          { name: 'body', type: 'text', nullable: false },
        ],
        policy: { selectRule: 'public', insertRule: 'public', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'newsletter_subscribers',
        columns: [
          { name: 'email', type: 'text', nullable: false },
          { name: 'source', type: 'text' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'public', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'restaurant',
    name: 'Menu & Delivery Orders',
    description: 'Menu items, customer food orders, delivery addresses, and order status.',
    tables: [
      {
        name: 'menu_items',
        columns: [
          { name: 'name', type: 'text', nullable: false },
          { name: 'category', type: 'text' },
          { name: 'price', type: 'numeric' },
          { name: 'image_url', type: 'text' },
          { name: 'is_available', type: 'boolean' },
        ],
        policy: { selectRule: 'public', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'food_orders',
        columns: [
          { name: 'customer_name', type: 'text', nullable: false },
          { name: 'phone', type: 'text' },
          { name: 'address', type: 'text' },
          { name: 'items', type: 'jsonb' },
          { name: 'total_amount', type: 'numeric' },
          { name: 'status', type: 'text' },
        ],
        policy: { selectRule: 'service_only', insertRule: 'public', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'clinic',
    name: 'Clinic Management',
    description: 'Clinicians, appointment schedules, visit notes, and private patient files.',
    tables: [
      {
        name: 'clinic_doctors',
        columns: [
          { name: 'full_name', type: 'text', nullable: false },
          { name: 'specialty', type: 'text' },
          { name: 'is_active', type: 'boolean' },
        ],
        policy: { selectRule: 'public', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'clinic_appointments',
        columns: [
          { name: 'user_id', type: 'uuid' },
          { name: 'doctor_id', type: 'uuid' },
          { name: 'scheduled_at', type: 'timestamp', nullable: false },
          { name: 'status', type: 'text' },
          { name: 'notes', type: 'text' },
        ],
        policy: { selectRule: 'owner', insertRule: 'authenticated', updateRule: 'owner', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'inventory',
    name: 'Inventory Management',
    description: 'Warehouses, SKUs, stock levels, and audit-logged stock movements.',
    tables: [
      {
        name: 'inventory_items',
        columns: [
          { name: 'sku', type: 'text', nullable: false },
          { name: 'name', type: 'text', nullable: false },
          { name: 'quantity', type: 'integer', nullable: false },
          { name: 'reorder_level', type: 'integer' },
          { name: 'unit_cost', type: 'numeric' },
        ],
        policy: { selectRule: 'authenticated', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'stock_movements',
        columns: [
          { name: 'item_id', type: 'uuid' },
          { name: 'user_id', type: 'uuid' },
          { name: 'delta', type: 'integer', nullable: false },
          { name: 'reason', type: 'text' },
        ],
        policy: { selectRule: 'authenticated', insertRule: 'authenticated', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'community',
    name: 'Community Platform',
    description: 'Discussion channels, posts, replies, and member profiles.',
    tables: [
      {
        name: 'community_posts',
        columns: [
          { name: 'user_id', type: 'uuid' },
          { name: 'title', type: 'text', nullable: false },
          { name: 'body', type: 'text', nullable: false },
          { name: 'category', type: 'text' },
        ],
        policy: { selectRule: 'public', insertRule: 'authenticated', updateRule: 'owner', deleteRule: 'owner', ownerColumn: 'user_id' },
      },
      {
        name: 'community_replies',
        columns: [
          { name: 'post_id', type: 'uuid' },
          { name: 'user_id', type: 'uuid' },
          { name: 'body', type: 'text', nullable: false },
        ],
        policy: { selectRule: 'public', insertRule: 'authenticated', updateRule: 'owner', deleteRule: 'owner', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'field_service',
    name: 'Field Service Management',
    description: 'Field visits, expense reports, evidence uploads, and offline-ready job status.',
    tables: [
      {
        name: 'field_visits',
        columns: [
          { name: 'user_id', type: 'uuid' },
          { name: 'site_name', type: 'text', nullable: false },
          { name: 'status', type: 'text' },
          { name: 'notes', type: 'text' },
          { name: 'evidence_path', type: 'text' },
        ],
        policy: { selectRule: 'owner', insertRule: 'authenticated', updateRule: 'owner', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'field_expenses',
        columns: [
          { name: 'user_id', type: 'uuid' },
          { name: 'visit_id', type: 'uuid' },
          { name: 'amount', type: 'numeric', nullable: false },
          { name: 'category', type: 'text' },
          { name: 'approved', type: 'boolean' },
        ],
        policy: { selectRule: 'owner', insertRule: 'authenticated', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
  {
    slug: 'events',
    name: 'Event Management',
    description: 'Events, ticket tiers, registrations, and check-in tracking.',
    tables: [
      {
        name: 'events',
        columns: [
          { name: 'title', type: 'text', nullable: false },
          { name: 'venue', type: 'text' },
          { name: 'starts_at', type: 'timestamp', nullable: false },
          { name: 'capacity', type: 'integer' },
        ],
        policy: { selectRule: 'public', insertRule: 'service_only', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
      {
        name: 'event_registrations',
        columns: [
          { name: 'event_id', type: 'uuid' },
          { name: 'user_id', type: 'uuid' },
          { name: 'ticket_code', type: 'text' },
          { name: 'checked_in', type: 'boolean' },
        ],
        policy: { selectRule: 'owner', insertRule: 'authenticated', updateRule: 'service_only', deleteRule: 'service_only', ownerColumn: 'user_id' },
      },
    ],
  },
];

export async function applyBlueprintToProject(db: DbClient, projectId: string, slug: string) {
  const bp = BLUEPRINTS.find((b) => b.slug === slug);
  if (!bp) return null;

  return db.transaction(async db => {
  const schemaIdent = quoteIdent(projectSchemaName(projectId), 'schema');
  await db.exec(`CREATE SCHEMA IF NOT EXISTS ${schemaIdent}`);

  const createdTables: string[] = [];
  for (const tbl of bp.tables) {
    const tableIdent = quoteIdent(tbl.name, 'table name');
    const colSql = [
      `"id" UUID PRIMARY KEY DEFAULT gen_random_uuid()`,
      `"created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
      `"updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()`,
      ...tbl.columns.map(
        (c) => `${quoteIdent(c.name, 'column name')} ${PG_TYPE_MAP[c.type]}${c.nullable === false ? ' NOT NULL' : ''}`
      ),
    ].join(',\n  ');

    await db.exec(`CREATE TABLE IF NOT EXISTS ${schemaIdent}.${tableIdent} (\n  ${colSql}\n);`);

    await db.query(
      `INSERT INTO _msb_tables (id, project_id, name, schema_def)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (project_id, name) DO NOTHING`,
      [randomUUID(), projectId, tbl.name, JSON.stringify(tbl.columns)]
    );

    const pol = tbl.policy;
    await db.query(
      `INSERT INTO _msb_policies
        (id, project_id, table_name, select_rule, insert_rule, update_rule, delete_rule, owner_column)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (project_id, table_name) DO NOTHING`,
      [
        randomUUID(),
        projectId,
        tbl.name,
        pol.selectRule,
        pol.insertRule,
        pol.updateRule,
        pol.deleteRule,
        pol.ownerColumn,
      ]
    );
    createdTables.push(tbl.name);
  }

  return { blueprint: bp.slug, name: bp.name, tables: createdTables };
  });
}

