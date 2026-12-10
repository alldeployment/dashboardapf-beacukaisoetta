import { NextResponse } from "next/server";
import { pool } from "@/lib/db";
import type { PoolClient } from "pg";

import { hitungRumusIndeks } from "@/lib/rumus-indeks";

type ModeIndeks = "MANUAL" | "OTOMATIS";

const RUMUS_CAPAIAN_DEFAULT =
  "((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo";

const RUMUS_PERSENTASE_SALDO_DEFAULT =
  "((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo";

const RUMUS_INDEKS_DEFAULT = "min(capaian / 81 * 100, 120%)";

const RUMUS_TRIWULAN_DEFAULT = {
  1: "min((tl_sudah_tuntas / saldo) / 0.40, 120%)",
  2: "min((tl_sudah_tuntas / saldo) / 0.50, 120%)",
  3: "min((tl_sudah_tuntas / saldo) / 0.62, 120%)",
  4: "min((tl_sudah_tuntas / saldo) / 0.81, 120%)",
} as const;

function getDefaultRumusTriwulan(quarter: 1 | 2 | 3 | 4) {
  return RUMUS_TRIWULAN_DEFAULT[quarter];
}

function normalizePercentLiterals(formula: string): string {
  return formula.replace(/(\d+(?:\.\d+)?)\s*%/g, (_match, value: string) =>
    String(Number(value) / 100)
  );
}

function calculateCapaian(
  saldo: number,
  tlBelumTuntas: number,
  tlSudahTuntas: number
): number {
  if (saldo <= 0) return 0;

  return (0.7 * tlBelumTuntas + tlSudahTuntas) / saldo;
}

// Memastikan kolom pada tabel lama tersedia.
// Tidak menghapus data yang sudah tersimpan.
async function ensureCapaianColumns() {
  await pool.query(`
    ALTER TABLE public.dashboard_capaian
      ADD COLUMN IF NOT EXISTS indeks_capaian_manual
        NUMERIC NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS indeks_capaian_mode
        VARCHAR(20) NOT NULL DEFAULT 'OTOMATIS'
  `);
}

// Menyediakan tabel khusus pengaturan setiap periode.
async function ensureCapaianPeriodeTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.dashboard_capaian_periode (
      tahun INTEGER PRIMARY KEY,
      capaian_manual NUMERIC NOT NULL DEFAULT 0,
      indeks_capaian_manual NUMERIC NOT NULL DEFAULT 0,
      indeks_capaian_mode VARCHAR(20) NOT NULL DEFAULT 'OTOMATIS',
      updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT dashboard_capaian_periode_mode_check
        CHECK (
          indeks_capaian_mode IN ('MANUAL', 'OTOMATIS')
        )
    )
  `);
}
// Menyimpan hasil capaian yang sudah difinalisasi per triwulan.
async function ensureQuarterSnapshotTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.dashboard_capaian_triwulan (
      id BIGSERIAL PRIMARY KEY,
      tahun INTEGER NOT NULL,
      triwulan SMALLINT NOT NULL
        CHECK (triwulan BETWEEN 1 AND 4),
      total_masuk_saldo INTEGER NOT NULL DEFAULT 0,
      belum_tl INTEGER NOT NULL DEFAULT 0,
      tl_belum_tuntas INTEGER NOT NULL DEFAULT 0,
      tl_sudah_tuntas INTEGER NOT NULL DEFAULT 0,
      capaian_dasar NUMERIC NOT NULL DEFAULT 0,
      capaian_persen NUMERIC NOT NULL DEFAULT 0,
      rumus_digunakan TEXT NOT NULL,
      rumus_dasar_digunakan TEXT NOT NULL DEFAULT '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo',
      is_finalized BOOLEAN NOT NULL DEFAULT FALSE,
      finalized_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT dashboard_capaian_triwulan_unique
        UNIQUE (tahun, triwulan)
    )
  `);

  await pool.query(`
    ALTER TABLE public.dashboard_capaian_triwulan
    ADD COLUMN IF NOT EXISTS rumus_dasar_digunakan TEXT
    NOT NULL DEFAULT '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo'
  `);
  await pool.query(`
  ALTER TABLE public.dashboard_capaian_triwulan
  ADD COLUMN IF NOT EXISTS total_rekomendasi
  INTEGER NOT NULL DEFAULT 0
`);
}

// Memastikan tabel riwayat triwulan tersedia.
async function ensureQuarterHistoryTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.recommendation_quarter_history (
      id BIGSERIAL PRIMARY KEY,
      recommendation_id INTEGER NOT NULL
        REFERENCES public.recommendations(id)
        ON DELETE CASCADE,
      tahun_periode INTEGER NOT NULL,
      triwulan SMALLINT
        CHECK (triwulan BETWEEN 1 AND 4),
      follow_up_status VARCHAR(50) NOT NULL,
      saldo_status VARCHAR(50) NOT NULL,
      capaian NUMERIC(5, 2) NOT NULL DEFAULT 0,
      is_finalized BOOLEAN NOT NULL DEFAULT FALSE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      is_folder_fallback BOOLEAN NOT NULL DEFAULT FALSE,
      folder_fallback_applied_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT recommendation_quarter_history_unique
        UNIQUE (recommendation_id, tahun_periode, triwulan)
    )
  `);

  await pool.query(`
    ALTER TABLE public.recommendation_quarter_history
    ADD COLUMN IF NOT EXISTS is_finalized BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await pool.query(`
  ALTER TABLE public.recommendation_quarter_history
    ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS carry_forward_from_year INTEGER,
    ADD COLUMN IF NOT EXISTS carry_forward_from_quarter SMALLINT,
    ADD COLUMN IF NOT EXISTS is_folder_fallback BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS folder_fallback_applied_at TIMESTAMPTZ
`);
  await pool.query(`
ALTER TABLE public.recommendations
ADD COLUMN IF NOT EXISTS triwulan_tidak_ditentukan
  BOOLEAN NOT NULL DEFAULT FALSE
`);
}

// Mencatat riwayat yang benar-benar dibuat oleh carry-forward triwulan.
// Data ini digunakan untuk pembatalan finalisasi triwulan secara aman.
async function ensureCarryForwardTrackingTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.recommendation_quarter_carry_forward (
      id BIGSERIAL PRIMARY KEY,
      source_year INTEGER NOT NULL,
      source_quarter SMALLINT NOT NULL,
      target_year INTEGER NOT NULL,
      target_quarter SMALLINT NOT NULL,

      source_history_id BIGINT NOT NULL
        REFERENCES public.recommendation_quarter_history(id)
        ON DELETE CASCADE,

      target_history_id BIGINT NOT NULL
        REFERENCES public.recommendation_quarter_history(id)
        ON DELETE CASCADE,

      recommendation_id INTEGER NOT NULL
        REFERENCES public.recommendations(id)
        ON DELETE CASCADE,

      target_history_updated_at TIMESTAMP NOT NULL,

      action_type VARCHAR(20) NOT NULL DEFAULT 'CREATED',

      previous_follow_up_status VARCHAR(50),
      previous_saldo_status VARCHAR(50),
      previous_capaian NUMERIC(5, 2),
      previous_carry_forward_from_year INTEGER,
      previous_carry_forward_from_quarter SMALLINT,

      applied_follow_up_status VARCHAR(50),
      applied_saldo_status VARCHAR(50),
      applied_capaian NUMERIC(5, 2),

      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT recommendation_quarter_carry_forward_unique
        UNIQUE (source_history_id, target_history_id)
    )
  `);

  // Migrasi tambahan untuk tabel tracking triwulan yang sudah ada.
  await pool.query(`
    ALTER TABLE public.recommendation_quarter_carry_forward
      ADD COLUMN IF NOT EXISTS action_type VARCHAR(20)
        NOT NULL DEFAULT 'CREATED',
      ADD COLUMN IF NOT EXISTS previous_follow_up_status VARCHAR(50),
      ADD COLUMN IF NOT EXISTS previous_saldo_status VARCHAR(50),
      ADD COLUMN IF NOT EXISTS previous_capaian NUMERIC(5, 2),
      ADD COLUMN IF NOT EXISTS previous_carry_forward_from_year INTEGER,
      ADD COLUMN IF NOT EXISTS previous_carry_forward_from_quarter SMALLINT,
      ADD COLUMN IF NOT EXISTS applied_follow_up_status VARCHAR(50),
      ADD COLUMN IF NOT EXISTS applied_saldo_status VARCHAR(50),
      ADD COLUMN IF NOT EXISTS applied_capaian NUMERIC(5, 2)
  `);

  // Tracking perpindahan posisi folder akibat finalisasi triwulan.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.recommendation_folder_carry_forward (
      id BIGSERIAL PRIMARY KEY,

      source_year INTEGER NOT NULL,
      source_quarter SMALLINT NOT NULL,
      target_year INTEGER NOT NULL,
      target_quarter SMALLINT NOT NULL,

      source VARCHAR(50) NOT NULL,
      category VARCHAR(100) NOT NULL,
      lha_number TEXT NOT NULL,

      action_type VARCHAR(20) NOT NULL
        CHECK (action_type IN ('CREATED', 'UPDATED')),

      previous_triwulan SMALLINT,
      previous_triwulan_aktif SMALLINT,

      applied_triwulan SMALLINT,
      applied_triwulan_aktif SMALLINT,

      target_folder_updated_at TEXT NOT NULL,

      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT recommendation_folder_carry_forward_unique
        UNIQUE (
          source_year,
          source_quarter,
          target_year,
          target_quarter,
          source,
          category,
          lha_number
        )
    )
  `);
}

// =====================================================
// TRACKING FINALISASI TAHUNAN
// =====================================================
async function ensureYearFinalizationTable() {
  // Menyimpan status finalisasi tahunan.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.dashboard_capaian_tahun_finalisasi (
      tahun INTEGER PRIMARY KEY,
      tahun_tujuan INTEGER NOT NULL,
      jumlah_rekomendasi_dibawa INTEGER NOT NULL DEFAULT 0,
      finalized_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  // Migrasi tambahan untuk tabel finalisasi tahunan yang sudah ada.
  await pool.query(`
ALTER TABLE public.dashboard_capaian_tahun_finalisasi
  ADD COLUMN IF NOT EXISTS tahun_tujuan INTEGER,
  ADD COLUMN IF NOT EXISTS jumlah_rekomendasi_dibawa
    INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS finalized_at
    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
`);

  // Isi tahun tujuan untuk data lama yang belum memilikinya.
  await pool.query(`
UPDATE public.dashboard_capaian_tahun_finalisasi
SET tahun_tujuan = tahun + 1
WHERE tahun_tujuan IS NULL
`);

  // Pastikan tahun tujuan wajib terisi.
  await pool.query(`
ALTER TABLE public.dashboard_capaian_tahun_finalisasi
ALTER COLUMN tahun_tujuan SET NOT NULL
`);

  // Tracking rekomendasi yang dibawa dari tahun sebelumnya.
  // Tabel ini terpisah dari tracking finalisasi triwulan.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.recommendation_year_carry_forward (
      id BIGSERIAL PRIMARY KEY,

      source_year INTEGER NOT NULL,
      target_year INTEGER NOT NULL,
      source_quarter SMALLINT,

      recommendation_id INTEGER NOT NULL
        REFERENCES public.recommendations(id)
        ON DELETE CASCADE,

      target_history_id BIGINT NOT NULL
        REFERENCES public.recommendation_quarter_history(id)
        ON DELETE CASCADE,

      action_type VARCHAR(20) NOT NULL
        CHECK (action_type IN ('CREATED', 'REACTIVATED')),

      target_history_updated_at TIMESTAMPTZ NOT NULL,

      previous_follow_up_status VARCHAR(50),
      previous_saldo_status VARCHAR(50),
      previous_capaian NUMERIC(5, 2),

      previous_carry_forward_from_year INTEGER,
      previous_carry_forward_from_quarter SMALLINT,
      previous_is_folder_fallback BOOLEAN,
      previous_folder_fallback_applied_at TIMESTAMPTZ,

      applied_follow_up_status VARCHAR(50),
      applied_saldo_status VARCHAR(50),
      applied_capaian NUMERIC(5, 2),

      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT recommendation_year_carry_forward_unique
        UNIQUE (source_year, target_year, recommendation_id)
    )
  `);

  // Migrasi untuk tabel tracking tahunan yang sudah ada.
  await pool.query(`
    ALTER TABLE public.recommendation_year_carry_forward
    ADD COLUMN IF NOT EXISTS source_quarter SMALLINT
  `);

  await pool.query(`
    UPDATE public.recommendation_year_carry_forward yf
    SET source_quarter = h.carry_forward_from_quarter
    FROM public.recommendation_quarter_history h
    WHERE h.id = yf.target_history_id
      AND yf.source_quarter IS NULL
      AND h.carry_forward_from_year = yf.source_year
  `);

  await pool.query(`
    ALTER TABLE public.recommendation_year_carry_forward
      ADD COLUMN IF NOT EXISTS previous_is_folder_fallback BOOLEAN,
      ADD COLUMN IF NOT EXISTS previous_folder_fallback_applied_at TIMESTAMPTZ
  `);

  // Tracking perubahan posisi folder akibat finalisasi tahunan.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.recommendation_year_folder_carry_forward (
      id BIGSERIAL PRIMARY KEY,

      source_year INTEGER NOT NULL,
      target_year INTEGER NOT NULL,

      source VARCHAR(50) NOT NULL,
      category VARCHAR(100) NOT NULL,
      lha_number TEXT NOT NULL,

      action_type VARCHAR(20) NOT NULL
        CHECK (action_type IN ('CREATED', 'UPDATED')),

      previous_triwulan SMALLINT,
      previous_triwulan_aktif SMALLINT,

      applied_triwulan SMALLINT,
      applied_triwulan_aktif SMALLINT,

      target_folder_updated_at TEXT NOT NULL,

      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CONSTRAINT recommendation_year_folder_carry_forward_unique
        UNIQUE (
          source_year,
          target_year,
          source,
          category,
          lha_number
        )
    )
  `);
}

// Semua operasi finalisasi pada tahun yang sama memakai kunci ini.
// Tahun dikunci berurutan agar proses lintas tahun tidak saling deadlock.
async function lockFinalizationYears(client: PoolClient, years: number[]) {
  const orderedYears = [...new Set(years)].sort((a, b) => a - b);

  for (const lockedYear of orderedYears) {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `FINALISASI_TAHUN:${lockedYear}`,
    ]);
  }
}

async function ensureFinalizationIndexes() {
  const indexes = [
    `
    CREATE UNIQUE INDEX IF NOT EXISTS
      dashboard_capaian_triwulan_period_uidx
    ON public.dashboard_capaian_triwulan (tahun, triwulan)
    `,
    `
    CREATE UNIQUE INDEX IF NOT EXISTS
      recommendation_quarter_history_period_uidx
    ON public.recommendation_quarter_history (
      recommendation_id,
      tahun_periode,
      triwulan
    )
    `,
    `
    CREATE UNIQUE INDEX IF NOT EXISTS
      recommendation_quarter_carry_forward_pair_uidx
    ON public.recommendation_quarter_carry_forward (
      source_history_id,
      target_history_id
    )
    `,
    `
    CREATE UNIQUE INDEX IF NOT EXISTS
      recommendation_folder_carry_forward_period_uidx
    ON public.recommendation_folder_carry_forward (
      source_year,
      source_quarter,
      target_year,
      target_quarter,
      source,
      category,
      lha_number
    )
    `,
    `
    CREATE UNIQUE INDEX IF NOT EXISTS
      recommendation_folder_quarter_period_uidx
    ON public.recommendation_folder_quarter (
      source,
      category,
      lha_number,
      tahun_periode
    )
    `,
  ];

  for (const sql of indexes) {
    await pool.query(sql);
  }

  console.log("FINALISASI: UNIQUE INDEX berhasil diperiksa.");
}

// Pengaturan rumus berlaku global untuk seluruh periode.

async function getOrCreateRumus() {
  const dbCheck = await pool.query(`
  SELECT
    current_database() AS database,
    current_schema() AS schema,
    current_setting('search_path') AS search_path,
    (
      SELECT string_agg(column_name, ', ' ORDER BY ordinal_position)
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'pengaturan_rumus_capaian'
    ) AS columns
`);

  console.log("PEMERIKSAAN DATABASE RUMUS:", dbCheck.rows[0]);
  console.log("TAHAP RUMUS: ALTER TABLE");
  await pool.query(`
  
  ALTER TABLE public.pengaturan_rumus_capaian
  ADD COLUMN IF NOT EXISTS rumus_persentase_saldo TEXT
  NOT NULL DEFAULT '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo',

      ADD COLUMN IF NOT EXISTS rumus_triwulan_1 TEXT
      NOT NULL DEFAULT 'min(capaian / 0.40, 120%)',
    
    ADD COLUMN IF NOT EXISTS rumus_triwulan_2 TEXT
      NOT NULL DEFAULT 'min(capaian / 0.50, 120%)',
    
    ADD COLUMN IF NOT EXISTS rumus_triwulan_3 TEXT
      NOT NULL DEFAULT 'min(capaian / 0.62, 120%)',
    
    ADD COLUMN IF NOT EXISTS rumus_triwulan_4 TEXT
      NOT NULL DEFAULT 'min(capaian / 0.81, 120%)'
`);
  // Memperbaiki nilai lama yang masih menggunakan rumus capaian dasar.
  // Rumus custom yang pernah disimpan tidak akan ditimpa.
  await pool.query(`
UPDATE public.pengaturan_rumus_capaian
SET
rumus_persentase_saldo = CASE
  WHEN TRIM(COALESCE(rumus_persentase_saldo, '')) IN (
    'masuk_saldo / total_rekomendasi',
    '((70% * tl_belum_tuntas) + tl_sudah_tuntas) / saldo'
  )
  THEN '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo'
  ELSE rumus_persentase_saldo
END,
  rumus_triwulan_1 = CASE
    WHEN TRIM(rumus_triwulan_1) =
      '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo'
    THEN 'min(capaian / 0.40, 120%)'
    ELSE rumus_triwulan_1
  END,

  rumus_triwulan_2 = CASE
    WHEN TRIM(rumus_triwulan_2) =
      '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo'
    THEN 'min(capaian / 0.50, 120%)'
    ELSE rumus_triwulan_2
  END,

  rumus_triwulan_3 = CASE
    WHEN TRIM(rumus_triwulan_3) =
      '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo'
    THEN 'min(capaian / 0.62, 120%)'
    ELSE rumus_triwulan_3
  END,

  rumus_triwulan_4 = CASE
    WHEN TRIM(rumus_triwulan_4) =
      '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo'
    THEN 'min(capaian / 0.81, 120%)'
    ELSE rumus_triwulan_4
  END
WHERE id = 1
`);
  // Perbarui default kolom rumus triwulan saja.
  // Tidak mengubah rumus utama maupun rumus indeks global.
  await pool.query(`
    ALTER TABLE public.pengaturan_rumus_capaian
      ALTER COLUMN rumus_triwulan_1
        SET DEFAULT 'min((tl_sudah_tuntas / saldo) / 0.40, 120%)',
      ALTER COLUMN rumus_triwulan_2
        SET DEFAULT 'min((tl_sudah_tuntas / saldo) / 0.50, 120%)',
      ALTER COLUMN rumus_triwulan_3
        SET DEFAULT 'min((tl_sudah_tuntas / saldo) / 0.62, 120%)',
      ALTER COLUMN rumus_triwulan_4
        SET DEFAULT 'min((tl_sudah_tuntas / saldo) / 0.81, 120%)'
  `);

  // Migrasikan hanya rumus lama yang masih menggunakan default.
  // Rumus custom yang dibuat pengguna tetap dipertahankan.
  await pool.query(`
    UPDATE public.pengaturan_rumus_capaian
    SET
      rumus_triwulan_1 = CASE
        WHEN TRIM(COALESCE(rumus_triwulan_1, '')) IN (
          '',
          'min(capaian / 0.40, 120%)',
          '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo'
        )
        THEN 'min((tl_sudah_tuntas / saldo) / 0.40, 120%)'
        ELSE rumus_triwulan_1
      END,

      rumus_triwulan_2 = CASE
        WHEN TRIM(COALESCE(rumus_triwulan_2, '')) IN (
          '',
          'min(capaian / 0.50, 120%)',
          '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo'
        )
        THEN 'min((tl_sudah_tuntas / saldo) / 0.50, 120%)'
        ELSE rumus_triwulan_2
      END,

      rumus_triwulan_3 = CASE
        WHEN TRIM(COALESCE(rumus_triwulan_3, '')) IN (
          '',
          'min(capaian / 0.62, 120%)',
          '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo'
        )
        THEN 'min((tl_sudah_tuntas / saldo) / 0.62, 120%)'
        ELSE rumus_triwulan_3
      END,

      rumus_triwulan_4 = CASE
        WHEN TRIM(COALESCE(rumus_triwulan_4, '')) IN (
          '',
          'min(capaian / 0.81, 120%)',
          '((70% * tl_belum_tuntas) + (100% * tl_sudah_tuntas)) / saldo'
        )
        THEN 'min((tl_sudah_tuntas / saldo) / 0.81, 120%)'
        ELSE rumus_triwulan_4
      END,

      updated_at = CURRENT_TIMESTAMP
    WHERE id = 1
  `);
  console.log("TAHAP RUMUS: INSERT");
  await pool.query(
    `
    INSERT INTO public.pengaturan_rumus_capaian (
      id,
      rumus_capaian,
      rumus_indeks,
      rumus_persentase_saldo,
      versi,
      updated_at
    )
    VALUES (1, $1, $2, $3, 1, CURRENT_TIMESTAMP)
    ON CONFLICT (id) DO NOTHING
    `,
    [
      RUMUS_CAPAIAN_DEFAULT,
      RUMUS_INDEKS_DEFAULT,
      RUMUS_PERSENTASE_SALDO_DEFAULT,
    ]
  );

  console.log("TAHAP RUMUS: SELECT");

  const result = await pool.query(`
    SELECT
      r.id,
      r.rumus_capaian,
      r.rumus_indeks,
      r.rumus_persentase_saldo,
      r.rumus_triwulan_1,
      r.rumus_triwulan_2,
      r.rumus_triwulan_3,
      r.rumus_triwulan_4,
      r.versi,
      r.updated_at
    FROM public.pengaturan_rumus_capaian AS r
    WHERE r.id = 1
    LIMIT 1
  `);

  return result.rows[0];
}

// Membuat pengaturan untuk tahun tertentu jika belum ada.
// Pengaturan lama disalin sebagai nilai awal untuk tahun berjalan.
// Tahun lain dimulai menggunakan mode otomatis.
async function getOrCreateCapaian(year: number) {
  await ensureCapaianPeriodeTable();

  const currentYear = new Date().getFullYear();

  await pool.query(
    `
    INSERT INTO public.dashboard_capaian_periode (
      tahun,
      capaian_manual,
      indeks_capaian_manual,
      indeks_capaian_mode,
      updated_at
    )
    SELECT
      $1::int,

      CASE
        WHEN $1::int = $2::int
        THEN COALESCE(dc.capaian_manual, 0)
        ELSE 0
      END,

      CASE
        WHEN $1::int = $2::int
        THEN COALESCE(dc.indeks_capaian_manual, 0)
        ELSE 0
      END,

      CASE
        WHEN $1::int = $2::int
          AND dc.indeks_capaian_mode = 'MANUAL'
        THEN 'MANUAL'
        ELSE 'OTOMATIS'
      END,

      CURRENT_TIMESTAMP

    FROM (SELECT 1) AS seed
    LEFT JOIN public.dashboard_capaian dc
      ON dc.id = 1

    ON CONFLICT (tahun) DO NOTHING
    `,
    [year, currentYear]
  );

  const result = await pool.query(
    `
    SELECT
      tahun,
      capaian_manual,
      indeks_capaian_manual,
      indeks_capaian_mode,
      updated_at
    FROM public.dashboard_capaian_periode
    WHERE tahun = $1
    LIMIT 1
    `,
    [year]
  );

  return result.rows[0];
}

// Mengambil data rekomendasi sesuai periode.
// year = null berarti seluruh tahun, untuk kompatibilitas
// dengan pemanggilan API lama tanpa parameter year.
// Mengambil data rekomendasi sesuai periode.
// year = null berarti seluruh tahun.

async function getSummary(year: number | null) {
  const result = await pool.query(
    `
    SELECT
    COUNT(*)::int AS total_rekomendasi,

COUNT(*) FILTER (
  WHERE UPPER(TRIM(COALESCE(h.follow_up_status, r.follow_up_status, '')))
    = 'BELUM_TL'
)::int AS total_belum_tl,

COUNT(*) FILTER (
  WHERE UPPER(TRIM(COALESCE(h.follow_up_status, r.follow_up_status, '')))
    IN ('SUDAH_TL', 'BELUM_TUNTAS', 'TL_BELUM_TUNTAS')
)::int AS total_tl_belum_tuntas,

COUNT(*) FILTER (
  WHERE UPPER(TRIM(COALESCE(h.follow_up_status, r.follow_up_status, '')))
  = 'SUDAH_TUNTAS'
)::int AS total_tl_sudah_tuntas,
      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(h.saldo_status, r.saldo_status, '')))
          = 'MASUK_SALDO'
      )::int AS saldo,

      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(h.saldo_status, r.saldo_status, '')))
          = 'MASUK_SALDO'
          AND UPPER(TRIM(COALESCE(h.follow_up_status, r.follow_up_status, '')))
            = 'BELUM_TL'
      )::int AS belum_tl,

      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(h.saldo_status, r.saldo_status, '')))
          = 'MASUK_SALDO'
          AND UPPER(TRIM(COALESCE(h.follow_up_status, r.follow_up_status, '')))
            IN ('SUDAH_TL', 'BELUM_TUNTAS', 'TL_BELUM_TUNTAS')
      )::int AS tl_belum_tuntas,

      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(h.saldo_status, r.saldo_status, '')))
          = 'MASUK_SALDO'
          AND UPPER(TRIM(COALESCE(h.follow_up_status, r.follow_up_status, '')))
          = 'SUDAH_TUNTAS'
      )::int AS tl_sudah_tuntas,

      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(h.saldo_status, r.saldo_status, '')))
          = 'MASUK_SALDO'
      )::int AS masuk_saldo,

      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(h.saldo_status, r.saldo_status, '')))
          = 'MASUK_SALDO'
          AND UPPER(TRIM(COALESCE(h.follow_up_status, r.follow_up_status, '')))
            = 'BELUM_TL'
      )::int AS masuk_belum_tl,

      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(h.saldo_status, r.saldo_status, '')))
          = 'MASUK_SALDO'
          AND UPPER(TRIM(COALESCE(h.follow_up_status, r.follow_up_status, '')))
            IN ('SUDAH_TL', 'BELUM_TUNTAS', 'TL_BELUM_TUNTAS')
      )::int AS masuk_tl_belum_tuntas,

      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(h.saldo_status, r.saldo_status, '')))
          = 'MASUK_SALDO'
          AND UPPER(TRIM(COALESCE(h.follow_up_status, r.follow_up_status, '')))
          = 'SUDAH_TUNTAS'
      )::int AS masuk_tl_sudah_tuntas

    FROM public.recommendations r

    LEFT JOIN LATERAL (
      SELECT
        qh.follow_up_status,
        qh.saldo_status
      FROM public.recommendation_quarter_history qh
      WHERE qh.recommendation_id = r.id
        AND qh.is_active = TRUE
        AND (
          $1::int IS NULL
          OR qh.tahun_periode = $1::int
        )
      ORDER BY
        qh.tahun_periode DESC,
        qh.triwulan DESC,
        qh.id DESC
      LIMIT 1
    ) h ON TRUE

    WHERE r.asal_recommendation_id IS NULL
    AND (
      $1::int IS NULL
      OR r.tahun_periode = $1::int
      OR h.follow_up_status IS NOT NULL
    )
    `,
    [year]
  );

  return result.rows[0];
}

// Mengambil data rekomendasi berdasarkan tahun dan triwulan LHA/LHP.
async function getSummaryTriwulan(year: number, quarter: number) {
  const result = await pool.query(
    `
    SELECT
      COUNT(*)::int AS saldo,

      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(follow_up_status, ''))) = 'BELUM_TL'
          AND UPPER(TRIM(COALESCE(saldo_status, ''))) = 'MASUK_SALDO'
    ) AS belum_tl,
    
    COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(follow_up_status, ''))) = 'SUDAH_TL'
          AND UPPER(TRIM(COALESCE(saldo_status, ''))) = 'MASUK_SALDO'
    ) AS tl_belum_tuntas,
    
    COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(follow_up_status, ''))) = 'SUDAH_TUNTAS'
          AND UPPER(TRIM(COALESCE(saldo_status, ''))) = 'MASUK_SALDO'
    ) AS tl_sudah_tuntas

    FROM public.recommendations

    WHERE lha_date IS NOT NULL
      AND EXTRACT(YEAR FROM lha_date::date) = $1
      AND EXTRACT(QUARTER FROM lha_date::date) = $2
    `,
    [year, quarter]
  );

  return result.rows[0];
}
// Mengambil ringkasan berdasarkan riwayat triwulan
// yang dipilih pada setiap rekomendasi.

async function getSummaryTriwulanHistory(year: number, quarter: number) {
  const result = await pool.query(
    `
    WITH effective_recommendations AS (
      SELECT
        COALESCE(h.follow_up_status, r.follow_up_status) AS follow_up_status,
        COALESCE(h.saldo_status, r.saldo_status) AS saldo_status

      FROM public.recommendations r

      LEFT JOIN LATERAL (
        SELECT
          fq.triwulan_aktif
        FROM public.recommendation_folder_quarter fq
        WHERE fq.source = r.source
          AND COALESCE(fq.category, '') = COALESCE(r.category, '')
          AND COALESCE(fq.lha_number, '') = COALESCE(r.lha_number, '')
          AND fq.tahun_periode = $1
        LIMIT 1
      ) folder_quarter ON TRUE

      LEFT JOIN LATERAL (
        SELECT
          qh.id,
          qh.follow_up_status,
          qh.saldo_status
        FROM public.recommendation_quarter_history qh
        WHERE qh.recommendation_id = r.id
          AND qh.tahun_periode = $1
          AND qh.triwulan = $2
          AND qh.is_active = TRUE
          AND qh.is_folder_fallback = FALSE
        ORDER BY qh.id DESC
        LIMIT 1
      ) h ON TRUE

      WHERE r.asal_recommendation_id IS NULL

      AND (
        h.id IS NOT NULL
        OR COALESCE(r.triwulan_tidak_ditentukan, FALSE) = FALSE
      )
      
      AND (
        h.id IS NOT NULL
      
        OR (
          r.tahun_periode = $1
      
          AND NOT EXISTS (
            SELECT 1
            FROM public.recommendation_quarter_history existing_history
            WHERE existing_history.recommendation_id = r.id
              AND existing_history.tahun_periode = $1
              AND existing_history.is_active = TRUE
              AND existing_history.is_folder_fallback = FALSE
          )
      
          AND folder_quarter.triwulan_aktif = $2
        )
      )
    )

    SELECT
    -- Semua rekomendasi pada triwulan masuk penyebut.
    COUNT(*)::int AS total_rekomendasi,
  
    -- Jumlah yang masuk saldo hanya untuk informasi.
    COUNT(*) FILTER (
      WHERE UPPER(TRIM(COALESCE(saldo_status, ''))) = 'MASUK_SALDO'
    )::int AS saldo,
  
    -- Status tindak lanjut dihitung tanpa membatasi status saldo.
    COUNT(*) FILTER (
      WHERE UPPER(TRIM(COALESCE(follow_up_status, ''))) = 'BELUM_TL'
    )::int AS belum_tl,
  
    COUNT(*) FILTER (
      WHERE UPPER(TRIM(COALESCE(follow_up_status, '')))
        IN ('SUDAH_TL', 'BELUM_TUNTAS', 'TL_BELUM_TUNTAS')
    )::int AS tl_belum_tuntas,
  
    -- Hanya status SUDAH_TUNTAS yang mendapat kontribusi 100%.
    COUNT(*) FILTER (
      WHERE UPPER(TRIM(COALESCE(follow_up_status, ''))) = 'SUDAH_TUNTAS'
    )::int AS tl_sudah_tuntas

    FROM effective_recommendations
    `,
    [year, quarter]
  );

  return result.rows[0];
}

// GET: membaca capaian dan menghitung indeks.
export async function GET(request: Request) {
  let tahap = "Memulai GET";

  try {
    const { searchParams } = new URL(request.url);
    const yearParam = searchParams.get("year");

    let year: number | null = null;

    if (yearParam !== null) {
      const parsedYear = Number(yearParam);

      if (
        !/^\d{4}$/.test(yearParam) ||
        !Number.isInteger(parsedYear) ||
        parsedYear < 1900 ||
        parsedYear > 9998
      ) {
        return NextResponse.json(
          {
            ok: false,
            message: "Tahun periode tidak valid.",
          },
          { status: 400 }
        );
      }

      year = parsedYear;
    }

    await ensureCapaianColumns();
    await ensureCapaianPeriodeTable();
    await ensureQuarterHistoryTable();
    await ensureQuarterSnapshotTable();
    await ensureYearFinalizationTable();

    const settingsYear = year ?? new Date().getFullYear();

    const finalisasiTahunResult = await pool.query(
      `
      SELECT
        tahun,
        tahun_tujuan,
        jumlah_rekomendasi_dibawa,
        finalized_at
      FROM public.dashboard_capaian_tahun_finalisasi
      WHERE tahun = $1
      LIMIT 1
      `,
      [settingsYear]
    );

    const finalisasiTahun = finalisasiTahunResult.rows[0] ?? null;

    tahap = "Mengambil pengaturan capaian";
    const saved = await getOrCreateCapaian(settingsYear);

    tahap = "Mengambil pengaturan rumus";
    const rumusTersimpan = await getOrCreateRumus();

    tahap = "Mengambil ringkasan rekomendasi";
    const summary = await getSummary(year);

    tahap = "Menghitung data triwulan";

    // =====================================================
    // DATA SELURUH REKOMENDASI
    // =====================================================
    const totalRekomendasi = Number(summary?.total_rekomendasi ?? 0);

    const totalBelumTL = Number(summary?.total_belum_tl ?? 0);
    const totalTLBelumTuntas = Number(summary?.total_tl_belum_tuntas ?? 0);
    const totalTLSudahTuntas = Number(summary?.total_tl_sudah_tuntas ?? 0);

    // =====================================================
    // DATA REKOMENDASI MASUK SALDO
    // =====================================================
    const saldo = Number(summary?.saldo ?? 0);
    const belumTL = Number(summary?.belum_tl ?? 0);
    const tlBelumTuntas = Number(summary?.tl_belum_tuntas ?? 0);
    const tlSudahTuntas = Number(summary?.tl_sudah_tuntas ?? 0);
    // =====================================================
    // PERHITUNGAN 4 TRIWULAN
    // =====================================================

    const rumusDasar =
      String(rumusTersimpan?.rumus_capaian ?? "").trim() ||
      RUMUS_CAPAIAN_DEFAULT;

    const triwulanData = [];

    for (const quarter of [1, 2, 3, 4] as const) {
      const quarterSummary = await getSummaryTriwulanHistory(
        settingsYear,
        quarter
      );

      // Periksa apakah triwulan sudah difinalisasi.
      const snapshotResult = await pool.query(
        `
    SELECT *
    FROM public.dashboard_capaian_triwulan
    WHERE tahun = $1
      AND triwulan = $2
      AND is_finalized = TRUE
    LIMIT 1
    `,
        [settingsYear, quarter]
      );

      const snapshot = snapshotResult.rows[0];

      // Jika sudah final, gunakan snapshot yang tersimpan.
      if (snapshot) {
        triwulanData.push({
          nomor: quarter,
          capaian: Number(snapshot.capaian_persen) / 100,
          capaian_persen: Number(snapshot.capaian_persen),
          capaian_dasar: Number(snapshot.capaian_dasar),
          rumus: snapshot.rumus_digunakan,
          rumus_dasar: snapshot.rumus_dasar_digunakan,
          total_rekomendasi: Number(snapshot.total_rekomendasi ?? 0),
          total_masuk_saldo: Number(snapshot.total_masuk_saldo),
          belum_tl: Number(snapshot.belum_tl),
          tl_belum_tuntas: Number(snapshot.tl_belum_tuntas),
          tl_sudah_tuntas: Number(snapshot.tl_sudah_tuntas),
          is_finalized: true,
          finalized_at: snapshot.finalized_at,
        });

        continue;
      }

      const totalRekomendasiQuarter = Number(
        quarterSummary?.total_rekomendasi ?? 0
      );

      const saldoQuarter = Number(quarterSummary?.saldo ?? 0);
      const belumTLQuarter = Number(quarterSummary?.belum_tl ?? 0);
      const tlBelumTuntasQuarter = Number(quarterSummary?.tl_belum_tuntas ?? 0);
      const tlSudahTuntasQuarter = Number(quarterSummary?.tl_sudah_tuntas ?? 0);

      const rumusKey = `rumus_triwulan_${quarter}` as
        | "rumus_triwulan_1"
        | "rumus_triwulan_2"
        | "rumus_triwulan_3"
        | "rumus_triwulan_4";

      const rumus =
        String(rumusTersimpan?.[rumusKey] ?? "").trim() ||
        getDefaultRumusTriwulan(quarter);

      const capaianDasarQuarter =
        totalRekomendasiQuarter > 0
          ? hitungRumusIndeks(normalizePercentLiterals(rumusDasar), {
              capaian: 0,
              saldo: totalRekomendasiQuarter,
              belum_tl: belumTLQuarter,
              tl_belum_tuntas: tlBelumTuntasQuarter,
              tl_sudah_tuntas: tlSudahTuntasQuarter,
            })
          : 0;

      if (!Number.isFinite(capaianDasarQuarter)) {
        throw new Error(`Capaian dasar Triwulan ${quarter} tidak valid.`);
      }

      const capaianQuarter =
        totalRekomendasiQuarter > 0
          ? hitungRumusIndeks(normalizePercentLiterals(rumus), {
              capaian: capaianDasarQuarter,
              saldo: totalRekomendasiQuarter,
              belum_tl: belumTLQuarter,
              tl_belum_tuntas: tlBelumTuntasQuarter,
              tl_sudah_tuntas: tlSudahTuntasQuarter,
            })
          : 0;

      if (!Number.isFinite(capaianQuarter)) {
        throw new Error(`Hasil perhitungan Triwulan ${quarter} tidak valid.`);
      }

      triwulanData.push({
        nomor: quarter,
        capaian: capaianQuarter,
        capaian_persen: capaianQuarter * 100,
        capaian_dasar: capaianDasarQuarter,
        rumus,
        total_rekomendasi: totalRekomendasiQuarter,
        total_masuk_saldo: saldoQuarter,
        belum_tl: belumTLQuarter,
        tl_belum_tuntas: tlBelumTuntasQuarter,
        tl_sudah_tuntas: tlSudahTuntasQuarter,
        is_finalized: false,
        finalized_at: null,
      });
    }
    // =====================================================
    // CAPAIAN OTOMATIS SELURUH REKOMENDASI
    // Pembagi = total seluruh rekomendasi
    // =====================================================
    const rumusCapaian =
      String(rumusTersimpan?.rumus_capaian ?? "").trim() ||
      RUMUS_CAPAIAN_DEFAULT;

    const capaianOtomatis =
      totalRekomendasi > 0
        ? hitungRumusIndeks(normalizePercentLiterals(rumusCapaian), {
            capaian: 0,
            saldo: totalRekomendasi,
            belum_tl: totalBelumTL,
            tl_belum_tuntas: totalTLBelumTuntas,
            tl_sudah_tuntas: totalTLSudahTuntas,
          })
        : 0;

    if (!Number.isFinite(capaianOtomatis)) {
      throw new Error("Hasil rumus Capaian Otomatis tidak valid.");
    }

    // =====================================================
    // INDEKS CAPAIAN OTOMATIS
    // =====================================================
    const rumusIndeks =
      String(rumusTersimpan?.rumus_indeks ?? "").trim() || RUMUS_INDEKS_DEFAULT;

    const indeksCapaianOtomatis = hitungRumusIndeks(rumusIndeks, {
      capaian: capaianOtomatis,
      saldo: totalRekomendasi,
      tl_belum_tuntas: totalTLBelumTuntas,
      tl_sudah_tuntas: totalTLSudahTuntas,
    });

    // =====================================================
    // PERSENTASE SALDO
    // Pembagi = hanya rekomendasi masuk saldo
    // =====================================================
    const rumusPersentaseSaldo =
      String(rumusTersimpan?.rumus_persentase_saldo ?? "").trim() ||
      RUMUS_PERSENTASE_SALDO_DEFAULT;

    const masukSaldo = Number(summary?.masuk_saldo ?? 0);

    const masukTLBelumTuntas = Number(summary?.masuk_tl_belum_tuntas ?? 0);

    const masukTLSudahTuntas = Number(summary?.masuk_tl_sudah_tuntas ?? 0);

    const persentaseSaldoOtomatis =
      masukSaldo > 0
        ? hitungRumusIndeks(normalizePercentLiterals(rumusPersentaseSaldo), {
            saldo: masukSaldo,
            tl_belum_tuntas: masukTLBelumTuntas,
            tl_sudah_tuntas: masukTLSudahTuntas,
          })
        : 0;

    if (!Number.isFinite(persentaseSaldoOtomatis)) {
      throw new Error("Hasil rumus Persentase Saldo tidak valid.");
    }

    const mode: ModeIndeks =
      saved?.indeks_capaian_mode === "MANUAL" ? "MANUAL" : "OTOMATIS";

    const indeksCapaianManual = Number(saved?.indeks_capaian_manual ?? 0);

    const indeksCapaianMentah =
      mode === "MANUAL" ? indeksCapaianManual / 100 : indeksCapaianOtomatis;

    const indeksCapaian = Number.isFinite(indeksCapaianMentah)
      ? Math.max(0, indeksCapaianMentah)
      : 0;

    return NextResponse.json({
      ok: true,
      year,

      data: {
        rumus: rumusTersimpan,
        triwulan: triwulanData,

        // STATUS FINALISASI TAHUN
        is_year_finalized: Boolean(finalisasiTahun),
        finalisasi_tahun: finalisasiTahun,

        persentase_saldo: persentaseSaldoOtomatis,

        capaian_manual: Number(saved?.capaian_manual ?? 0),

        capaian_otomatis: capaianOtomatis,

        indeks_capaian: indeksCapaian,

        indeks_capaian_manual: indeksCapaianManual,

        indeks_capaian_otomatis: indeksCapaianOtomatis,

        indeks_capaian_mode: mode,

        total_rekomendasi: totalRekomendasi,
        total_belum_tl: totalBelumTL,
        total_tl_belum_tuntas: totalTLBelumTuntas,
        total_tl_sudah_tuntas: totalTLSudahTuntas,

        saldo,
        belum_tl: belumTL,
        tl_belum_tuntas: tlBelumTuntas,
        tl_sudah_tuntas: tlSudahTuntas,

        updated_at: saved?.updated_at,
      },
    });
  } catch (error) {
    console.error("GET /api/dashboard/capaian ERROR:", {
      tahap,
      error,
    });

    return NextResponse.json(
      {
        ok: false,
        tahap,
        message: "Gagal menghitung capaian dan indeks capaian.",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    );
  }
}
async function createFolderFallbackHistory(
  client: PoolClient,
  year: number,
  quarter: number
) {
  const result = await client.query(
    `
    INSERT INTO public.recommendation_quarter_history (
      recommendation_id,
      tahun_periode,
      triwulan,
      follow_up_status,
      saldo_status,
      is_finalized,
      is_active,
      is_folder_fallback,
      folder_fallback_applied_at,
      updated_at
    )
    SELECT
    r.id,
    $1::INTEGER,
    $2::SMALLINT,
    COALESCE(NULLIF(TRIM(r.follow_up_status), ''), 'BELUM_TL'),
      COALESCE(NULLIF(TRIM(r.saldo_status), ''), 'BELUM_SALDO'),
      FALSE,
      TRUE,
      TRUE,
      CURRENT_TIMESTAMP,
      CURRENT_TIMESTAMP
    FROM public.recommendations r

    INNER JOIN public.recommendation_folder_quarter fq
      ON fq.source = r.source
      AND COALESCE(fq.category, '') = COALESCE(r.category, '')
      AND COALESCE(fq.lha_number, '') = COALESCE(r.lha_number, '')
      AND fq.tahun_periode = $1

     

      WHERE r.asal_recommendation_id IS NULL
      AND r.tahun_periode = $1
      AND COALESCE(r.triwulan_tidak_ditentukan, FALSE) = FALSE
      AND fq.triwulan_aktif = $2
    
      AND NOT EXISTS (
        SELECT 1
        FROM public.recommendation_quarter_history existing_history
        WHERE existing_history.recommendation_id = r.id
          AND existing_history.tahun_periode = $1
          AND existing_history.is_active = TRUE
          AND existing_history.is_folder_fallback = FALSE
      )
    

      ON CONFLICT (recommendation_id, tahun_periode, triwulan)
      DO UPDATE SET
        follow_up_status = EXCLUDED.follow_up_status,
        saldo_status = EXCLUDED.saldo_status,
        capaian = EXCLUDED.capaian,
        is_active = TRUE,
        is_finalized = FALSE,
        is_folder_fallback = TRUE,
        folder_fallback_applied_at = CURRENT_TIMESTAMP,
        updated_at = CURRENT_TIMESTAMP
      WHERE
        public.recommendation_quarter_history.is_active = FALSE
        AND public.recommendation_quarter_history.is_finalized = FALSE
        AND public.recommendation_quarter_history.is_folder_fallback = TRUE
        AND public.recommendation_quarter_history.updated_at
            IS NOT DISTINCT FROM
            public.recommendation_quarter_history.folder_fallback_applied_at
      
      RETURNING id
    `,
    [year, quarter]
  );

  return Number(result.rowCount ?? 0);
}
type CarryForwardFolderInput = {
  source: string;
  category: string;
  lha_number: string;
};

async function carryForwardFolderPositions(
  client: PoolClient,
  sourceRows: CarryForwardFolderInput[],
  year: number,
  quarter: number,
  targetYear: number,
  targetQuarter: number
) {
  const folders = new Map<string, CarryForwardFolderInput>();

  // Ambil folder unik dari rekomendasi yang dibawa.
  for (const item of sourceRows) {
    const key = JSON.stringify([item.source, item.category, item.lha_number]);

    folders.set(key, {
      source: item.source,
      category: item.category,
      lha_number: item.lha_number,
    });
  }

  let tracked = 0;

  for (const folder of folders.values()) {
    const existingResult = await client.query(
      `
      SELECT *
      FROM public.recommendation_folder_quarter
      WHERE source = $1
        AND category = $2
        AND lha_number = $3
        AND tahun_periode = $4
      FOR UPDATE
      `,
      [folder.source, folder.category, folder.lha_number, targetYear]
    );

    let actionType: "CREATED" | "UPDATED" | null = null;

    let previousQuarter: number | null = null;
    let previousActiveQuarter: number | null = null;

    let appliedQuarter: number | null = null;

    let folderRow = existingResult.rows[0] ?? null;

    // Jika folder tujuan belum tersedia, buat folder baru.
    if (!folderRow) {
      const insertResult = await client.query(
        `
        INSERT INTO public.recommendation_folder_quarter (
          source,
          category,
          lha_number,
          tahun_periode,
          triwulan,
          triwulan_aktif
        )
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (
          source,
          category,
          lha_number,
          tahun_periode
        )
        DO NOTHING
        RETURNING id
        `,
        [
          folder.source,
          folder.category,
          folder.lha_number,
          targetYear,
          targetQuarter,
          targetQuarter,
        ]
      );

      if (insertResult.rows.length > 0) {
        actionType = "CREATED";
        appliedQuarter = targetQuarter;
      } else {
        // Jika dibuat oleh proses lain, baca kembali foldernya.
        const retryResult = await client.query(
          `
          SELECT *
          FROM public.recommendation_folder_quarter
          WHERE source = $1
            AND category = $2
            AND lha_number = $3
            AND tahun_periode = $4
          FOR UPDATE
          `,
          [folder.source, folder.category, folder.lha_number, targetYear]
        );

        folderRow = retryResult.rows[0] ?? null;
      }
    }

    // Jika folder sudah ada, simpan posisi sebelumnya.
    if (folderRow && actionType === null) {
      previousQuarter =
        folderRow.triwulan === null ? null : Number(folderRow.triwulan);

      previousActiveQuarter =
        folderRow.triwulan_aktif === null
          ? null
          : Number(folderRow.triwulan_aktif);

      // Tidak perlu mengubah folder jika sudah berada di tujuan.
      if (previousActiveQuarter !== targetQuarter) {
        const updateResult = await client.query(
          `
  UPDATE public.recommendation_folder_quarter
  SET
    triwulan_aktif = $1,
    updated_at = CURRENT_TIMESTAMP
  WHERE id = $2
  RETURNING
    id,
    triwulan,
    triwulan_aktif
  `,
          [targetQuarter, folderRow.id]
        );

        if (updateResult.rows.length > 0) {
          folderRow = updateResult.rows[0];
          actionType = "UPDATED";
          appliedQuarter = previousQuarter;
        }
      }
    }

    // Tidak ada perubahan berarti tidak perlu dicatat.
    if (actionType === null) {
      continue;
    }

    // Catat perubahan folder dengan timestamp presisi dari database.
    await client.query(
      `
      INSERT INTO public.recommendation_folder_carry_forward (
        source_year,
        source_quarter,
        target_year,
        target_quarter,
        source,
        category,
        lha_number,
        action_type,
        previous_triwulan,
        previous_triwulan_aktif,
        applied_triwulan,
        applied_triwulan_aktif,
        target_folder_updated_at
      )
      SELECT
        $1::INTEGER,
        $2::SMALLINT,
        $3::INTEGER,
        $4::SMALLINT,
        $5::VARCHAR(50),
        $6::VARCHAR(100),
        $7::TEXT,
        $8::VARCHAR(20),
        $9::SMALLINT,
        $10::SMALLINT,
        $11::SMALLINT,
        $12::SMALLINT,
        TO_CHAR(
          fq.updated_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD HH24:MI:SS.US'
        )
      FROM public.recommendation_folder_quarter fq
      WHERE fq.source::VARCHAR(50) = $5::VARCHAR(50)
        AND fq.category::VARCHAR(100) = $6::VARCHAR(100)
        AND fq.lha_number::TEXT = $7::TEXT
        AND fq.tahun_periode = $3::INTEGER
    
      ON CONFLICT (
        source_year,
        source_quarter,
        target_year,
        target_quarter,
        source,
        category,
        lha_number
      )
      DO NOTHING
      `,
      [
        year,
        quarter,
        targetYear,
        targetQuarter,
        folder.source,
        folder.category,
        folder.lha_number,
        actionType,
        previousQuarter,
        previousActiveQuarter,
        appliedQuarter,
        targetQuarter,
      ]
    );

    tracked++;
  }

  return tracked;
}

async function carryForwardUnfinishedRecommendations(
  client: PoolClient,
  year: number,
  quarter: number
) {
  // TW1 -> TW2
  // TW2 -> TW3
  // TW3 -> TW4
  // TW4 -> TW1 tahun berikutnya
  const targetYear = quarter === 4 ? year + 1 : year;
  const targetQuarter = quarter === 4 ? 1 : quarter + 1;

  // Ambil SELURUH rekomendasi aktif dari triwulan sumber.
  // Rekomendasi bawaan dari triwulan sebelumnya juga ikut.
  const sourceResult = await client.query(
    `
    SELECT
      r.id,
      r.source,
      r.category,
      r.lha_number,
      h.id AS source_history_id,
      h.follow_up_status,
      h.saldo_status,
      h.capaian
    FROM public.recommendations r
    INNER JOIN public.recommendation_quarter_history h
      ON h.recommendation_id = r.id
    WHERE h.tahun_periode = $1
      AND h.triwulan = $2
      AND h.is_active = TRUE
      AND h.is_finalized = TRUE
      AND r.asal_recommendation_id IS NULL
      AND (
        $2 <> 4
        OR UPPER(TRIM(COALESCE(h.follow_up_status, ''))) <> 'SUDAH_TUNTAS'
      )
    ORDER BY r.id
    FOR UPDATE OF r, h
    `,
    [year, quarter]
  );

  let moved = 0;
  let alreadyPresent = 0;
  let skipped = 0;

  // Semua folder dari rekomendasi sumber harus diperiksa,
  // termasuk rekomendasi yang ternyata sudah ada di tujuan.
  const sourceFolders: CarryForwardFolderInput[] = sourceResult.rows.map(
    (item) => ({
      source: item.source,
      category: item.category,
      lha_number: item.lha_number,
    })
  );

  for (const item of sourceResult.rows) {
    const existingResult = await client.query(
      `
      SELECT *
      FROM public.recommendation_quarter_history
      WHERE recommendation_id = $1
        AND tahun_periode = $2
        AND triwulan IS NOT DISTINCT FROM $3
      FOR UPDATE
      `,
      [item.id, targetYear, targetQuarter]
    );

    let targetHistory: { id: number; updated_at: Date } | null = null;
    let actionType: "CREATED" | "REACTIVATED";
    let previous: Record<string, unknown> | null = null;

    // ============================================
    // 1. JIKA RIWAYAT TUJUAN BELUM ADA
    // ============================================
    if (existingResult.rows.length === 0) {
      const insertResult = await client.query(
        `
        INSERT INTO public.recommendation_quarter_history (
          recommendation_id,
          tahun_periode,
          triwulan,
          follow_up_status,
          saldo_status,
          capaian,
          is_finalized,
          is_active,
          carry_forward_from_year,
          carry_forward_from_quarter,
          is_folder_fallback,
          updated_at
        )
        VALUES (
          $1, $2, $3, $4, $5, $6,
          FALSE, TRUE, $7, $8, FALSE, CURRENT_TIMESTAMP
        )
        ON CONFLICT (recommendation_id, tahun_periode, triwulan)
        DO NOTHING
        RETURNING id, updated_at
        `,
        [
          item.id,
          targetYear,
          targetQuarter,
          item.follow_up_status,
          item.saldo_status,
          item.capaian,
          year,
          quarter,
        ]
      );

      if (insertResult.rows.length === 0) {
        skipped++;
        continue;
      }

      targetHistory = insertResult.rows[0];
      actionType = "CREATED";
    } else {
      const existing = existingResult.rows[0];

      // ============================================
      // 2. JIKA SUDAH AKTIF DI TRIWULAN TUJUAN
      // ============================================
      // Tidak membuat duplikasi dan tidak menimpa
      // status yang sudah tersimpan di tujuan.
      if (existing.is_active) {
        alreadyPresent++;
        continue;
      }

      // Riwayat yang sudah difinalisasi tidak boleh
      // diaktifkan kembali secara otomatis.
      if (existing.is_finalized) {
        skipped++;
        continue;
      }

      // ============================================
      // 3. JIKA RIWAYAT TUJUAN PERNAH ADA
      // TETAPI SUDAH TIDAK AKTIF
      // ============================================
      previous = {
        follow_up_status: existing.follow_up_status,
        saldo_status: existing.saldo_status,
        capaian: existing.capaian,
        carry_forward_from_year: existing.carry_forward_from_year,
        carry_forward_from_quarter: existing.carry_forward_from_quarter,
      };

      const updateResult = await client.query(
        `
        UPDATE public.recommendation_quarter_history
        SET
          follow_up_status = $1,
          saldo_status = $2,
          capaian = $3,
          is_active = TRUE,
          is_finalized = FALSE,
          carry_forward_from_year = $4,
          carry_forward_from_quarter = $5,
          is_folder_fallback = FALSE,
          folder_fallback_applied_at = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $6
          AND is_active = FALSE
          AND is_finalized = FALSE
        RETURNING id, updated_at
        `,
        [
          item.follow_up_status,
          item.saldo_status,
          item.capaian,
          year,
          quarter,
          existing.id,
        ]
      );

      if (updateResult.rows.length === 0) {
        skipped++;
        continue;
      }

      targetHistory = updateResult.rows[0];
      actionType = "REACTIVATED";
    }

    if (!targetHistory) {
      skipped++;
      continue;
    }

    // ============================================
    // 4. SIMPAN CATATAN CARRY FORWARD
    // ============================================
    // Dibutuhkan agar pembatalan finalisasi dapat
    // mengembalikan kondisi riwayat sebelumnya.
    await client.query(
      `
      INSERT INTO public.recommendation_quarter_carry_forward (
        source_year,
        source_quarter,
        target_year,
        target_quarter,
        source_history_id,
        target_history_id,
        recommendation_id,
        target_history_updated_at,
        action_type,
        previous_follow_up_status,
        previous_saldo_status,
        previous_capaian,
        previous_carry_forward_from_year,
        previous_carry_forward_from_quarter,
        applied_follow_up_status,
        applied_saldo_status,
        applied_capaian
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9,
        $10, $11, $12, $13, $14, $15, $16, $17
      )
      ON CONFLICT (source_history_id, target_history_id)
      DO NOTHING
      `,
      [
        year,
        quarter,
        targetYear,
        targetQuarter,
        item.source_history_id,
        targetHistory.id,
        item.id,
        targetHistory.updated_at,
        actionType,
        previous?.follow_up_status ?? null,
        previous?.saldo_status ?? null,
        previous?.capaian ?? null,
        previous?.carry_forward_from_year ?? null,
        previous?.carry_forward_from_quarter ?? null,
        item.follow_up_status,
        item.saldo_status,
        item.capaian,
      ]
    );

    moved++;
  }

  // ============================================
  // 5. PROSES SELURUH FOLDER SUMBER
  // ============================================
  // Tidak hanya folder dari rekomendasi yang baru dibuat.
  const movedFolders = await carryForwardFolderPositions(
    client,
    sourceFolders,
    year,
    quarter,
    targetYear,
    targetQuarter
  );

  return {
    tahun_asal: year,
    triwulan_asal: quarter,
    tahun_tujuan: targetYear,
    triwulan_tujuan: targetQuarter,
    total_rekomendasi_sumber: sourceResult.rows.length,
    jumlah_rekomendasi_dibawa: moved,
    jumlah_rekomendasi_sudah_ada: alreadyPresent,
    jumlah_rekomendasi_dilewati: skipped,
    jumlah_folder_dibawa: movedFolders,
  };
}

type YearCarryForwardFolderInput = {
  source: string;
  category: string;
  lha_number: string;
};

async function carryForwardYearFolderPositions(
  client: PoolClient,
  sourceRows: YearCarryForwardFolderInput[],
  year: number,
  targetYear: number
) {
  const folders = new Map<string, YearCarryForwardFolderInput>();

  // Hindari memproses folder yang sama lebih dari satu kali.
  for (const item of sourceRows) {
    const key = JSON.stringify([item.source, item.category, item.lha_number]);

    folders.set(key, item);
  }

  let tracked = 0;

  for (const folder of folders.values()) {
    // Periksa apakah folder sudah tersedia di tahun tujuan.
    const existingResult = await client.query(
      `
      SELECT
        id,
        triwulan,
        triwulan_aktif
      FROM public.recommendation_folder_quarter
      WHERE source = $1
        AND category = $2
        AND lha_number = $3
        AND tahun_periode = $4
      FOR UPDATE
      `,
      [folder.source, folder.category, folder.lha_number, targetYear]
    );

    let folderRow = existingResult.rows[0] ?? null;

    let actionType: "CREATED" | "UPDATED" | null = null;

    let previousQuarter: number | null = null;
    let previousActiveQuarter: number | null = null;

    // ============================================
    // 1. BUAT FOLDER TAHUN TUJUAN JIKA BELUM ADA
    // ============================================
    if (!folderRow) {
      const insertResult = await client.query(
        `
        INSERT INTO public.recommendation_folder_quarter (
          source,
          category,
          lha_number,
          tahun_periode,
          triwulan,
          triwulan_aktif
        )
        VALUES ($1, $2, $3, $4, NULL, NULL)
        ON CONFLICT (
          source,
          category,
          lha_number,
          tahun_periode
        )
        DO NOTHING
        RETURNING
          id,
          triwulan,
          triwulan_aktif,
          TO_CHAR(
            updated_at AT TIME ZONE 'UTC',
            'YYYY-MM-DD HH24:MI:SS.US'
          ) AS updated_at_text
        `,
        [folder.source, folder.category, folder.lha_number, targetYear]
      );

      if (insertResult.rows.length > 0) {
        folderRow = insertResult.rows[0];
        actionType = "CREATED";
      } else {
        // Jika folder dibuat proses lain, ambil ulang datanya.
        const retryResult = await client.query(
          `
          SELECT
            id,
            triwulan,
            triwulan_aktif,
            TO_CHAR(
              updated_at AT TIME ZONE 'UTC',
              'YYYY-MM-DD HH24:MI:SS.US'
            ) AS updated_at_text
          FROM public.recommendation_folder_quarter
          WHERE source = $1
            AND category = $2
            AND lha_number = $3
            AND tahun_periode = $4
          FOR UPDATE
          `,
          [folder.source, folder.category, folder.lha_number, targetYear]
        );

        folderRow = retryResult.rows[0] ?? null;
      }
    }

    // ============================================
    // 2. PERBARUI POSISI FOLDER YANG SUDAH ADA
    // ============================================
    if (folderRow && actionType === null) {
      previousQuarter =
        folderRow.triwulan === null ? null : Number(folderRow.triwulan);

      previousActiveQuarter =
        folderRow.triwulan_aktif === null
          ? null
          : Number(folderRow.triwulan_aktif);

      if (previousQuarter !== null || previousActiveQuarter !== null) {
        const updateResult = await client.query(
          `
          UPDATE public.recommendation_folder_quarter
          SET
            triwulan = NULL,
            triwulan_aktif = NULL,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = $1
          RETURNING
            id,
            triwulan,
            triwulan_aktif,
            TO_CHAR(
              updated_at AT TIME ZONE 'UTC',
              'YYYY-MM-DD HH24:MI:SS.US'
            ) AS updated_at_text
          `,
          [folderRow.id]
        );

        if (updateResult.rows.length > 0) {
          folderRow = updateResult.rows[0];
          actionType = "UPDATED";
        }
      }
    }

    // Tidak ada perubahan, jadi tidak perlu tracking.
    if (actionType === null || !folderRow) {
      continue;
    }

    const folderUpdatedAt = folderRow.updated_at_text;

    if (!folderUpdatedAt) {
      throw new Error(
        `Timestamp folder ${folder.lha_number} tidak berhasil dibaca.`
      );
    }

    // ============================================
    // 3. CATAT PERUBAHAN FOLDER
    // ============================================
    const trackingResult = await client.query(
      `
      INSERT INTO public.recommendation_year_folder_carry_forward (
        source_year,
        target_year,
        source,
        category,
        lha_number,
        action_type,
        previous_triwulan,
        previous_triwulan_aktif,
        applied_triwulan,
        applied_triwulan_aktif,
        target_folder_updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      ON CONFLICT (
        source_year,
        target_year,
        source,
        category,
        lha_number
      )
      DO NOTHING
      RETURNING id
      `,
      [
        year,
        targetYear,
        folder.source,
        folder.category,
        folder.lha_number,
        actionType,
        previousQuarter,
        previousActiveQuarter,
        folderRow.triwulan,
        folderRow.triwulan_aktif,
        folderUpdatedAt,
      ]
    );

    // Jika tracking sudah ada, batalkan transaksi agar
    // perubahan folder tidak berjalan tanpa catatan.
    if (trackingResult.rowCount === 0) {
      throw new Error(
        `Tracking folder tahunan ${folder.lha_number} sudah ada. ` +
          `Batalkan finalisasi tahunan sebelumnya sebelum mengulang.`
      );
    }

    tracked++;
  }

  return tracked;
}
async function carryForwardUnfinishedRecommendationsForYear(
  client: PoolClient,
  year: number
) {
  const targetYear = year + 1;
  const targetQuarter: number | null = null;

  // Ambil satu status aktif terakhir per rekomendasi dari TW1-TW4.
  // Bila belum memiliki riwayat aktif, gunakan status utama rekomendasi
  // dan posisi folder tahun sumber.
  const sourceResult = await client.query(
    `
    WITH latest_history AS (
      SELECT DISTINCT ON (qh.recommendation_id)
        qh.id,
        qh.recommendation_id,
        qh.triwulan,
        qh.follow_up_status,
        qh.saldo_status,
        qh.capaian
      FROM public.recommendation_quarter_history qh
      WHERE qh.tahun_periode = $1
        AND qh.is_active = TRUE
        ORDER BY
        qh.recommendation_id,
        qh.updated_at DESC,
        qh.id DESC
    ),
    effective_recommendations AS (
      SELECT
        r.id,
        r.source,
        r.category,
        r.lha_number,
        lh.id AS source_history_id,
        CASE
        -- Jika ada riwayat aktif, hormati nilai triwulannya,
        -- termasuk NULL atau Belum Ditentukan.
        WHEN lh.id IS NOT NULL
          THEN lh.triwulan
      
        -- Gunakan penanda lama jika belum ada riwayat aktif.
        WHEN COALESCE(r.triwulan_tidak_ditentukan, FALSE) = TRUE
          THEN NULL::SMALLINT
      
        -- Gunakan posisi folder jika riwayat individu belum tersedia.
        ELSE folder_quarter.triwulan_aktif
      END AS source_quarter,
        COALESCE(
          NULLIF(TRIM(lh.follow_up_status), ''),
          NULLIF(TRIM(r.follow_up_status), ''),
          'BELUM_TL'
        ) AS follow_up_status,
        COALESCE(
          NULLIF(TRIM(lh.saldo_status), ''),
          NULLIF(TRIM(r.saldo_status), ''),
          'BELUM_SALDO'
        ) AS saldo_status,
        COALESCE(lh.capaian, 0) AS capaian
      FROM public.recommendations r
      LEFT JOIN latest_history lh
        ON lh.recommendation_id = r.id
      LEFT JOIN LATERAL (
        SELECT fq.id, fq.triwulan_aktif
        FROM public.recommendation_folder_quarter fq
        WHERE fq.source = r.source
          AND COALESCE(fq.category, '') = COALESCE(r.category, '')
          AND COALESCE(fq.lha_number, '') = COALESCE(r.lha_number, '')
          AND fq.tahun_periode = $1
        ORDER BY fq.id DESC
        LIMIT 1
      ) folder_quarter ON TRUE
      WHERE r.asal_recommendation_id IS NULL
        AND (
          r.tahun_periode = $1
          OR lh.id IS NOT NULL
          OR folder_quarter.id IS NOT NULL
        )
      FOR UPDATE OF r
    )
    SELECT *
    FROM effective_recommendations
    WHERE UPPER(TRIM(COALESCE(follow_up_status, '')))
      NOT IN ('SUDAH_TUNTAS', 'TL_SUDAH_TUNTAS')
    ORDER BY id
    `,
    [year]
  );

  let moved = 0;
  let alreadyPresent = 0;
  let skipped = 0;

  // Hanya folder yang benar-benar mendapat rekomendasi baru/reaktivasi
  // yang dipindahkan ke TW1 tahun berikutnya.
  const foldersToMove = new Map<string, YearCarryForwardFolderInput>();

  for (const item of sourceResult.rows) {
    const sourceQuarter =
      item.source_quarter === null || item.source_quarter === undefined
        ? null
        : Number(item.source_quarter);

    // Periksa SELURUH triwulan tahun tujuan agar tidak membuat
    // rekomendasi aktif ganda bila sudah ada di TW2/TW3/TW4.
    const activeTargetResult = await client.query(
      `
      SELECT id, triwulan
      FROM public.recommendation_quarter_history
      WHERE recommendation_id = $1
        AND tahun_periode = $2
        AND is_active = TRUE
      ORDER BY triwulan DESC, id DESC
      LIMIT 1
      FOR UPDATE
      `,
      [item.id, targetYear]
    );

    if (activeTargetResult.rows.length > 0) {
      alreadyPresent++;
      continue;
    }

    // Jika tidak ada riwayat aktif di tahun tujuan, cek baris TW1
    // yang mungkin pernah dibuat tetapi sekarang tidak aktif.
    const existingResult = await client.query(
      `
      SELECT *
      FROM public.recommendation_quarter_history
      WHERE recommendation_id = $1
        AND tahun_periode = $2
        AND triwulan IS NOT DISTINCT FROM $3
      FOR UPDATE
      `,
      [item.id, targetYear, targetQuarter]
    );

    let targetHistory: { id: number; updated_at: Date | string } | null = null;
    let actionType: "CREATED" | "REACTIVATED";
    let previous: Record<string, unknown> | null = null;

    if (existingResult.rows.length === 0) {
      const insertResult = await client.query(
        `
        INSERT INTO public.recommendation_quarter_history (
          recommendation_id,
          tahun_periode,
          triwulan,
          follow_up_status,
          saldo_status,
          capaian,
          is_finalized,
          is_active,
          carry_forward_from_year,
          carry_forward_from_quarter,
          is_folder_fallback,
          folder_fallback_applied_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, FALSE, TRUE, $7, $8, FALSE, NULL, CURRENT_TIMESTAMP)
        ON CONFLICT DO NOTHING
        RETURNING id, updated_at
        `,
        [
          item.id,
          targetYear,
          targetQuarter,
          item.follow_up_status,
          item.saldo_status,
          item.capaian,
          year,
          sourceQuarter,
        ]
      );

      if (insertResult.rows.length === 0) {
        skipped++;
        continue;
      }

      targetHistory = insertResult.rows[0];
      actionType = "CREATED";
    } else {
      const existing = existingResult.rows[0];

      if (existing.is_finalized) {
        skipped++;
        continue;
      }

      previous = {
        follow_up_status: existing.follow_up_status,
        saldo_status: existing.saldo_status,
        capaian: existing.capaian,
        carry_forward_from_year: existing.carry_forward_from_year,
        carry_forward_from_quarter: existing.carry_forward_from_quarter,
        is_folder_fallback: existing.is_folder_fallback,
        folder_fallback_applied_at: existing.folder_fallback_applied_at,
      };

      const updateResult = await client.query(
        `
        UPDATE public.recommendation_quarter_history
        SET
          follow_up_status = $1,
          saldo_status = $2,
          capaian = $3,
          is_active = TRUE,
          is_finalized = FALSE,
          carry_forward_from_year = $4,
          carry_forward_from_quarter = $5,
          is_folder_fallback = FALSE,
          folder_fallback_applied_at = NULL,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $6
          AND is_active = FALSE
          AND is_finalized = FALSE
        RETURNING id, updated_at
        `,
        [
          item.follow_up_status,
          item.saldo_status,
          item.capaian,
          year,
          sourceQuarter,
          existing.id,
        ]
      );

      if (updateResult.rows.length === 0) {
        skipped++;
        continue;
      }

      targetHistory = updateResult.rows[0];
      actionType = "REACTIVATED";
    }

    if (!targetHistory) {
      skipped++;
      continue;
    }

    // Simpan catatan agar proses pembatalan finalisasi tahunan
    // dapat mengembalikan kondisi riwayat sebelumnya.
    const trackingResult = await client.query(
      `
      INSERT INTO public.recommendation_year_carry_forward (
        source_year,
        target_year,
        source_quarter,
        recommendation_id,
        target_history_id,
        action_type,
        target_history_updated_at,
        previous_follow_up_status,
        previous_saldo_status,
        previous_capaian,
        previous_carry_forward_from_year,
        previous_carry_forward_from_quarter,
        previous_is_folder_fallback,
        previous_folder_fallback_applied_at,
        applied_follow_up_status,
        applied_saldo_status,
        applied_capaian
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9,
        $10, $11, $12, $13, $14, $15, $16, $17
      )
      ON CONFLICT (source_year, target_year, recommendation_id)
      DO NOTHING
      RETURNING id
      `,
      [
        year,
        targetYear,
        sourceQuarter,
        item.id,
        targetHistory.id,
        actionType,
        targetHistory.updated_at,
        previous?.follow_up_status ?? null,
        previous?.saldo_status ?? null,
        previous?.capaian ?? null,
        previous?.carry_forward_from_year ?? null,
        previous?.carry_forward_from_quarter ?? null,
        previous?.is_folder_fallback ?? null,
        previous?.folder_fallback_applied_at ?? null,
        item.follow_up_status,
        item.saldo_status,
        item.capaian,
      ]
    );

    if (trackingResult.rowCount === 0) {
      throw new Error(
        `Tracking rekomendasi ${item.id} sudah ada. ` +
          `Batalkan finalisasi tahunan sebelumnya sebelum mengulang.`
      );
    }

    const folderKey = JSON.stringify([
      item.source,
      item.category,
      item.lha_number,
    ]);

    foldersToMove.set(folderKey, {
      source: item.source,
      category: item.category,
      lha_number: item.lha_number,
    });

    moved++;
  }

  const movedFolders = await carryForwardYearFolderPositions(
    client,
    [...foldersToMove.values()],
    year,
    targetYear
  );

  return {
    tahun_asal: year,
    tahun_tujuan: targetYear,
    triwulan_tujuan: targetQuarter,
    total_rekomendasi_sumber: sourceResult.rows.length,
    jumlah_rekomendasi_dibawa: moved,
    jumlah_rekomendasi_sudah_ada: alreadyPresent,
    jumlah_rekomendasi_dilewati: skipped,
    jumlah_folder_dibawa: movedFolders,
  };
}
// POST: melakukan finalisasi dan menyimpan snapshot triwulan.
export async function POST(request: Request) {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await ensureQuarterHistoryTable();
    await ensureQuarterSnapshotTable();
    await ensureCarryForwardTrackingTable();
    await ensureFinalizationIndexes();
    await ensureYearFinalizationTable();

    const body = await request.json();

    const year = Number(body.year);

    if (!Number.isInteger(year) || year < 1900 || year > 9998) {
      return NextResponse.json(
        {
          ok: false,
          message: "Tahun periode tidak valid.",
        },
        { status: 400 }
      );
    }

    // =====================================================
    // FINALISASI TAHUN
    // =====================================================
    if (body.action === "FINALISASI_TAHUN") {
      if (year >= 9998) {
        return NextResponse.json(
          {
            ok: false,
            message: "Tahun tujuan tidak valid.",
          },
          { status: 400 }
        );
      }

      await client.query("BEGIN");
      transactionStarted = true;

      // Kunci tahun sumber dan tahun tujuan.
      // Mencegah finalisasi tahunan dan triwulanan berjalan bersamaan.
      await lockFinalizationYears(client, [year, year + 1]);

      // Periksa apakah tahun sumber sudah difinalisasi.
      const existingFinalization = await client.query(
        `
    SELECT tahun
    FROM public.dashboard_capaian_tahun_finalisasi
    WHERE tahun = $1
    FOR UPDATE
    `,
        [year]
      );

      if (existingFinalization.rows.length > 0) {
        await client.query("ROLLBACK");
        transactionStarted = false;

        return NextResponse.json(
          {
            ok: false,
            message: `Tahun ${year} sudah difinalisasi.`,
          },
          { status: 409 }
        );
      }

      // Tahun tujuan tidak boleh sudah memiliki finalisasi,
      // baik finalisasi tahunan maupun finalisasi triwulan.
      const targetFinalizationResult = await client.query(
        `
    SELECT
      EXISTS (
        SELECT 1
        FROM public.dashboard_capaian_tahun_finalisasi
        WHERE tahun = $1
      ) AS year_finalized,

      EXISTS (
        SELECT 1
        FROM public.dashboard_capaian_triwulan
        WHERE tahun = $1
          AND is_finalized = TRUE
      ) AS quarter_finalized
    `,
        [year + 1]
      );

      if (
        targetFinalizationResult.rows[0]?.year_finalized ||
        targetFinalizationResult.rows[0]?.quarter_finalized
      ) {
        throw new Error(
          `Tahun tujuan ${year + 1} sudah memiliki finalisasi. ` +
            `Batalkan finalisasi tahun atau triwulan tujuan terlebih dahulu.`
        );
      }

      // Bawa seluruh rekomendasi yang belum selesai dari TW1-TW4
      // ke TW1 tahun berikutnya.
      const carryForwardResult =
        await carryForwardUnfinishedRecommendationsForYear(client, year);

      // Simpan catatan finalisasi tahunan.
      await client.query(
        `
    INSERT INTO public.dashboard_capaian_tahun_finalisasi (
      tahun,
      tahun_tujuan,
      jumlah_rekomendasi_dibawa,
      finalized_at
    )
    VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
    `,
        [year, year + 1, carryForwardResult.jumlah_rekomendasi_dibawa]
      );

      await client.query("COMMIT");
      transactionStarted = false;

      return NextResponse.json({
        ok: true,
        message: `Tahun ${year} berhasil difinalisasi.`,
        carry_forward: carryForwardResult,
      });
    }

    // =====================================================
    // FINALISASI TRIWULAN LAMA TETAP BERJALAN
    // =====================================================
    const triwulan = Number(body.triwulan);

    if (![1, 2, 3, 4].includes(triwulan)) {
      return NextResponse.json(
        {
          ok: false,
          message: "Pilihan triwulan tidak valid.",
        },
        { status: 400 }
      );
    }

    if (
      !Number.isInteger(year) ||
      year < 1900 ||
      year > 9998 ||
      ![1, 2, 3, 4].includes(triwulan)
    ) {
      return NextResponse.json(
        {
          ok: false,
          message: "Tahun atau pilihan triwulan tidak valid.",
        },
        { status: 400 }
      );
    }

    // Ambil rumus yang saat ini digunakan.
    const rumusTersimpan = await getOrCreateRumus();

    const rumusDasar =
      String(rumusTersimpan?.rumus_capaian ?? "").trim() ||
      RUMUS_CAPAIAN_DEFAULT;

    const rumusKey = `rumus_triwulan_${triwulan}` as
      | "rumus_triwulan_1"
      | "rumus_triwulan_2"
      | "rumus_triwulan_3"
      | "rumus_triwulan_4";

    const rumusTriwulan =
      String(rumusTersimpan?.[rumusKey] ?? "").trim() ||
      getDefaultRumusTriwulan(triwulan as 1 | 2 | 3 | 4);

    await client.query("BEGIN");
    transactionStarted = true;

    // Kunci tahun sumber dan tahun tujuan jika TW4.
    // Mencegah konflik dengan finalisasi tahunan.
    await lockFinalizationYears(
      client,
      triwulan === 4 ? [year, year + 1] : [year]
    );

    // Kunci khusus triwulan yang sedang difinalisasi.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `${year}:${triwulan}`,
    ]);

    // Cegah finalisasi triwulan jika tahun tersebut
    // sudah difinalisasi secara tahunan.
    const annualLockResult = await client.query(
      `
        SELECT tahun
        FROM public.dashboard_capaian_tahun_finalisasi
        WHERE tahun = $1
        LIMIT 1
        `,
      [year]
    );

    if (annualLockResult.rows.length > 0) {
      throw new Error(
        `Tahun ${year} sudah difinalisasi tahunan. ` +
          `Batalkan finalisasi tahunan sebelum mengubah finalisasi triwulan.`
      );
    }

    // Khusus TW4, periksa apakah tahun berikutnya
    // sudah memiliki finalisasi tahunan atau triwulan.
    if (triwulan === 4) {
      const nextYearFinalized = await client.query(
        `
          SELECT
            EXISTS (
              SELECT 1
              FROM public.dashboard_capaian_tahun_finalisasi
              WHERE tahun = $1
            ) AS year_finalized,
      
            EXISTS (
              SELECT 1
              FROM public.dashboard_capaian_triwulan
              WHERE tahun = $1
                AND is_finalized = TRUE
            ) AS quarter_finalized
          `,
        [year + 1]
      );

      if (
        nextYearFinalized.rows[0]?.year_finalized ||
        nextYearFinalized.rows[0]?.quarter_finalized
      ) {
        throw new Error(
          `Tahun tujuan ${year + 1} sudah memiliki finalisasi. ` +
            `Batalkan finalisasi tujuan terlebih dahulu.`
        );
      }
    }
    // Buat riwayat untuk rekomendasi yang mengikuti triwulan folder.
    const fallbackCreated = await createFolderFallbackHistory(
      client,
      year,
      triwulan
    );

    console.log(
      `Riwayat fallback yang dibuat untuk TW${triwulan}:`,
      fallbackCreated
    );

    // Kunci sementara riwayat yang akan difinalisasi.
    await client.query(
      `
      SELECT id
      FROM public.recommendation_quarter_history
      WHERE tahun_periode = $1
        AND triwulan = $2
        AND is_active = TRUE
      FOR UPDATE
      `,
      [year, triwulan]
    );

    // Ambil ringkasan khusus triwulan tersebut.
    const summaryResult = await client.query(
      `
      WITH effective_recommendations AS (
        SELECT
          COALESCE(h.follow_up_status, r.follow_up_status)
            AS follow_up_status,
    
          COALESCE(h.saldo_status, r.saldo_status)
            AS saldo_status
    
        FROM public.recommendations r
    
        LEFT JOIN LATERAL (
          SELECT
            fq.triwulan_aktif
          FROM public.recommendation_folder_quarter fq
          WHERE fq.source = r.source
            AND COALESCE(fq.category, '') = COALESCE(r.category, '')
            AND COALESCE(fq.lha_number, '') = COALESCE(r.lha_number, '')
            AND fq.tahun_periode = $1
          LIMIT 1
        ) folder_quarter ON TRUE
    
        LEFT JOIN LATERAL (
          SELECT
            qh.id,
            qh.follow_up_status,
            qh.saldo_status
          FROM public.recommendation_quarter_history qh
          WHERE qh.recommendation_id = r.id
            AND qh.tahun_periode = $1
            AND qh.triwulan = $2
            AND qh.is_active = TRUE
            AND qh.is_folder_fallback = FALSE
          ORDER BY qh.id DESC
          LIMIT 1
        ) h ON TRUE
    
        WHERE r.asal_recommendation_id IS NULL

        AND (
          h.id IS NOT NULL
          OR COALESCE(r.triwulan_tidak_ditentukan, FALSE) = FALSE
        )
        
        AND (
          h.id IS NOT NULL
        
          OR (
            r.tahun_periode = $1
        
            AND NOT EXISTS (
              SELECT 1
              FROM public.recommendation_quarter_history existing_history
              WHERE existing_history.recommendation_id = r.id
                AND existing_history.tahun_periode = $1
                AND existing_history.is_active = TRUE
                AND existing_history.is_folder_fallback = FALSE
            )
        
            AND folder_quarter.triwulan_aktif = $2
          )
        )
      )
    
      SELECT
      -- Seluruh rekomendasi menjadi penyebut.
      COUNT(*)::int AS total_rekomendasi,
    
      -- Jumlah masuk saldo tetap dicatat terpisah.
      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(saldo_status, ''))) = 'MASUK_SALDO'
      )::int AS saldo,
    
      -- Status BELUM_TL dihitung dari semua rekomendasi.
      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(follow_up_status, ''))) = 'BELUM_TL'
      )::int AS belum_tl,
    
      -- SUDAH_TL tetapi belum tuntas tidak mendapat kontribusi.
      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(follow_up_status, '')))
          IN ('SUDAH_TL', 'BELUM_TUNTAS', 'TL_BELUM_TUNTAS')
      )::int AS tl_belum_tuntas,
    
      -- Hanya SUDAH_TUNTAS yang menjadi pembilang.
      COUNT(*) FILTER (
        WHERE UPPER(TRIM(COALESCE(follow_up_status, ''))) = 'SUDAH_TUNTAS'
      )::int AS tl_sudah_tuntas
    
      FROM effective_recommendations
      `,
      [year, triwulan]
    );

    const summary = summaryResult.rows[0];

    const totalRekomendasi = Number(summary?.total_rekomendasi ?? 0);

    const saldo = Number(summary?.saldo ?? 0);
    const belumTL = Number(summary?.belum_tl ?? 0);
    const tlBelumTuntas = Number(summary?.tl_belum_tuntas ?? 0);
    const tlSudahTuntas = Number(summary?.tl_sudah_tuntas ?? 0);

    const capaianDasar =
      totalRekomendasi > 0
        ? hitungRumusIndeks(normalizePercentLiterals(rumusDasar), {
            capaian: 0,
            saldo: totalRekomendasi,
            belum_tl: belumTL,
            tl_belum_tuntas: tlBelumTuntas,
            tl_sudah_tuntas: tlSudahTuntas,
          })
        : 0;

    if (!Number.isFinite(capaianDasar)) {
      throw new Error("Perhitungan capaian dasar tidak valid.");
    }

    // Hitung persentase akhir sesuai rumus triwulan.
    const capaian =
      totalRekomendasi > 0
        ? hitungRumusIndeks(normalizePercentLiterals(rumusTriwulan), {
            capaian: capaianDasar,
            saldo: totalRekomendasi,
            belum_tl: belumTL,
            tl_belum_tuntas: tlBelumTuntas,
            tl_sudah_tuntas: tlSudahTuntas,
          })
        : 0;

    if (!Number.isFinite(capaian)) {
      throw new Error(`Perhitungan Triwulan ${triwulan} tidak valid.`);
    }

    // Simpan snapshot secara permanen.
    const snapshotResult = await client.query(
      `
    INSERT INTO public.dashboard_capaian_triwulan (
  tahun,
  triwulan,
  total_rekomendasi,
  total_masuk_saldo,
  belum_tl,
  tl_belum_tuntas,
  tl_sudah_tuntas,
  capaian_dasar,
  capaian_persen,
  rumus_digunakan,
  rumus_dasar_digunakan,
  is_finalized,
  finalized_at,
  updated_at
)
      VALUES (
  $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
  TRUE,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
)
ON CONFLICT (tahun, triwulan)
DO UPDATE SET
    total_rekomendasi = EXCLUDED.total_rekomendasi,
    total_masuk_saldo = EXCLUDED.total_masuk_saldo,
    belum_tl = EXCLUDED.belum_tl,
    tl_belum_tuntas = EXCLUDED.tl_belum_tuntas,
    tl_sudah_tuntas = EXCLUDED.tl_sudah_tuntas,
    capaian_dasar = EXCLUDED.capaian_dasar,
    capaian_persen = EXCLUDED.capaian_persen,
    rumus_digunakan = EXCLUDED.rumus_digunakan,
    rumus_dasar_digunakan = EXCLUDED.rumus_dasar_digunakan,
    is_finalized = TRUE,
    finalized_at = CURRENT_TIMESTAMP,
    updated_at = CURRENT_TIMESTAMP
WHERE public.dashboard_capaian_triwulan.is_finalized = FALSE
RETURNING *
      `,
      [
        year,
        triwulan,
        totalRekomendasi,
        saldo,
        belumTL,
        tlBelumTuntas,
        tlSudahTuntas,
        capaianDasar,
        capaian * 100,
        rumusTriwulan,
        rumusDasar,
      ]
    );

    if (snapshotResult.rowCount === 0) {
      throw new Error(
        `Triwulan ${triwulan} tahun ${year} sudah memiliki snapshot.`
      );
    }
    // Kunci seluruh riwayat pada triwulan yang sudah difinalisasi.
    const finalizedHistoryResult = await client.query(
      `
      UPDATE public.recommendation_quarter_history
      SET is_finalized = TRUE
      WHERE tahun_periode = $1
        AND triwulan = $2
        AND is_active = TRUE
      RETURNING id, recommendation_id
      `,
      [year, triwulan]
    );

    console.log("RIWAYAT BERHASIL DIFINALISASI:", {
      tahun: year,
      triwulan,
      jumlah: finalizedHistoryResult.rowCount,
    });
    // Bawa rekomendasi yang sudah tuntas dan masuk saldo
    // ke triwulan berikutnya. TW4 tidak melakukan carry forward.
    const carryForwardResult = await carryForwardUnfinishedRecommendations(
      client,
      year,
      triwulan
    );
    await client.query("COMMIT");
    transactionStarted = false;

    return NextResponse.json({
      ok: true,
      message: `Triwulan ${triwulan} tahun ${year} berhasil difinalisasi.`,
      data: snapshotResult.rows[0],
      carry_forward: carryForwardResult,
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("ROLLBACK FINALISASI ERROR:", rollbackError);
      }
    }

    console.error("FINALISASI TRIWULAN ERROR:", error);

    return NextResponse.json(
      {
        ok: false,
        message:
          error instanceof Error
            ? error.message
            : "Gagal melakukan finalisasi triwulan.",
      },
      { status: 400 }
    );
  } finally {
    client.release();
  }
}

// =====================================================
// MEMBATALKAN FINALISASI TAHUNAN
// Snapshot triwulan tetap dipertahankan.
// =====================================================
async function rollbackYearFinalization(client: PoolClient, year: number) {
  const finalizationResult = await client.query(
    `
    SELECT tahun, tahun_tujuan
    FROM public.dashboard_capaian_tahun_finalisasi
    WHERE tahun = $1
    FOR UPDATE
    `,
    [year]
  );

  if (finalizationResult.rows.length === 0) {
    throw new Error(`Tahun ${year} belum difinalisasi tahunan.`);
  }

  const targetYear = Number(finalizationResult.rows[0].tahun_tujuan);

  // Pastikan tahun tujuan belum memiliki finalisasi lanjutan.
  const downstreamResult = await client.query(
    `
    SELECT
      EXISTS (
        SELECT 1
        FROM public.dashboard_capaian_tahun_finalisasi
        WHERE tahun = $1
      ) AS year_finalized,

      EXISTS (
        SELECT 1
        FROM public.dashboard_capaian_triwulan
        WHERE tahun = $1
          AND is_finalized = TRUE
      ) AS quarter_finalized
    `,
    [targetYear]
  );

  if (
    downstreamResult.rows[0]?.year_finalized ||
    downstreamResult.rows[0]?.quarter_finalized
  ) {
    throw new Error(
      `Tahun tujuan ${targetYear} sudah memiliki finalisasi lanjutan. ` +
        `Batalkan finalisasi tahun/triwulan ${targetYear} terlebih dahulu.`
    );
  }

  // =====================================================
  // 1. PERIKSA RIWAYAT REKOMENDASI
  // =====================================================

  const changedHistoryResult = await client.query(
    `
    SELECT COUNT(*)::int AS total
    FROM public.recommendation_year_carry_forward yf

    LEFT JOIN public.recommendation_quarter_history h
      ON h.id = yf.target_history_id

    LEFT JOIN LATERAL (
      SELECT successor.id
      FROM public.recommendation_quarter_history successor
      WHERE successor.recommendation_id = yf.recommendation_id
        AND successor.tahun_periode = yf.target_year
        AND successor.id <> yf.target_history_id
        AND successor.triwulan IS NULL
        AND successor.is_active = TRUE
        AND successor.is_finalized = FALSE

        AND successor.follow_up_status
          IS NOT DISTINCT FROM yf.applied_follow_up_status

        AND successor.saldo_status
          IS NOT DISTINCT FROM yf.applied_saldo_status

        AND successor.capaian
          IS NOT DISTINCT FROM yf.applied_capaian

        AND successor.carry_forward_from_year
          IS NOT DISTINCT FROM yf.source_year

        AND successor.carry_forward_from_quarter
          IS NOT DISTINCT FROM yf.source_quarter

        AND successor.is_folder_fallback = FALSE
        AND successor.folder_fallback_applied_at IS NULL

      ORDER BY successor.updated_at DESC, successor.id DESC
      LIMIT 1
    ) replacement ON TRUE

    WHERE yf.source_year = $1
      AND yf.target_year = $2
      AND (
        h.id IS NULL

        OR (
          h.is_active IS DISTINCT FROM TRUE
          AND replacement.id IS NULL
        )

        OR h.is_finalized IS DISTINCT FROM FALSE

        OR h.follow_up_status
          IS DISTINCT FROM yf.applied_follow_up_status

        OR h.saldo_status
          IS DISTINCT FROM yf.applied_saldo_status

        OR h.capaian
          IS DISTINCT FROM yf.applied_capaian

        OR h.carry_forward_from_year
          IS DISTINCT FROM yf.source_year

        OR h.carry_forward_from_quarter
          IS DISTINCT FROM yf.source_quarter

        OR h.is_folder_fallback IS DISTINCT FROM FALSE

        OR h.folder_fallback_applied_at IS NOT NULL

        OR (
          h.is_active = TRUE
          AND DATE_TRUNC('milliseconds', h.updated_at)
            IS DISTINCT FROM
            DATE_TRUNC('milliseconds', yf.target_history_updated_at)
        )
      )
    `,
    [year, targetYear]
  );

  const changedHistoryCount = Number(changedHistoryResult.rows[0]?.total ?? 0);

  if (changedHistoryCount > 0) {
    throw new Error(
      `${changedHistoryCount} riwayat rekomendasi di tahun ${targetYear} ` +
        `sudah berubah setelah finalisasi tahunan. Pulihkan/selesaikan ` +
        `perubahan lanjutan terlebih dahulu agar data manual tidak tertimpa.`
    );
  }

  // =====================================================
  // 2. PERIKSA POSISI FOLDER
  // =====================================================
  const changedFolderResult = await client.query(
    `
    SELECT COUNT(*)::int AS total
    FROM public.recommendation_year_folder_carry_forward cf
    LEFT JOIN public.recommendation_folder_quarter f
      ON f.source = cf.source
      AND f.category = cf.category
      AND f.lha_number = cf.lha_number
      AND f.tahun_periode = cf.target_year
    WHERE cf.source_year = $1
      AND cf.target_year = $2
      AND (
        (cf.action_type = 'UPDATED' AND f.id IS NULL)
      
        OR (
          f.id IS NOT NULL
      
          AND NOT (
            cf.action_type = 'CREATED'
            AND f.triwulan IS NULL
            AND f.triwulan_aktif IS NULL
          )
      
          AND (
            f.triwulan IS DISTINCT FROM cf.applied_triwulan
      
            OR f.triwulan_aktif
              IS DISTINCT FROM cf.applied_triwulan_aktif
      
            OR TO_CHAR(
              f.updated_at AT TIME ZONE 'UTC',
              'YYYY-MM-DD HH24:MI:SS.US'
            ) IS DISTINCT FROM cf.target_folder_updated_at
          )
        )
      )
    `,
    [year, targetYear]
  );

  const changedFolderCount = Number(changedFolderResult.rows[0]?.total ?? 0);

  if (changedFolderCount > 0) {
    throw new Error(
      `${changedFolderCount} posisi folder di tahun ${targetYear} ` +
        `sudah berubah setelah finalisasi tahunan. Pembatalan dihentikan ` +
        `agar perubahan manual tidak tertimpa.`
    );
  }

  // =====================================================
  // 3. HITUNG TRACKING RIWAYAT TAHUNAN
  // =====================================================
  const annualHistoryTrackingCountResult = await client.query(
    `
    SELECT COUNT(*)::int AS total
    FROM public.recommendation_year_carry_forward
    WHERE source_year = $1
      AND target_year = $2
    `,
    [year, targetYear]
  );

  const annualHistoryTrackingCount = Number(
    annualHistoryTrackingCountResult.rows[0]?.total ?? 0
  );

  // =====================================================
  // 4. PULIHKAN RIWAYAT REKOMENDASI
  // =====================================================
  const restoreHistoryResult = await client.query(
    `
    UPDATE public.recommendation_quarter_history h
    SET
      follow_up_status = CASE
        WHEN yf.action_type = 'REACTIVATED'
        THEN yf.previous_follow_up_status
        ELSE h.follow_up_status
      END,

      saldo_status = CASE
        WHEN yf.action_type = 'REACTIVATED'
        THEN yf.previous_saldo_status
        ELSE h.saldo_status
      END,

      capaian = CASE
        WHEN yf.action_type = 'REACTIVATED'
        THEN yf.previous_capaian
        ELSE h.capaian
      END,

      is_active = FALSE,
      is_finalized = FALSE,

      carry_forward_from_year =
        yf.previous_carry_forward_from_year,

      carry_forward_from_quarter =
        yf.previous_carry_forward_from_quarter,

      is_folder_fallback = CASE
        WHEN yf.action_type = 'REACTIVATED'
        THEN COALESCE(yf.previous_is_folder_fallback, FALSE)
        ELSE FALSE
      END,

      folder_fallback_applied_at = CASE
        WHEN yf.action_type = 'REACTIVATED'
        THEN yf.previous_folder_fallback_applied_at
        ELSE NULL
      END,

      updated_at = CURRENT_TIMESTAMP

    FROM public.recommendation_year_carry_forward yf

    WHERE yf.target_history_id = h.id
      AND yf.source_year = $1
      AND yf.target_year = $2
      
      AND h.carry_forward_from_year = yf.source_year
      AND h.carry_forward_from_quarter
        IS NOT DISTINCT FROM yf.source_quarter

    RETURNING h.id
    `,
    [year, targetYear]
  );

  if (
    Number(restoreHistoryResult.rowCount ?? 0) !== annualHistoryTrackingCount
  ) {
    throw new Error(
      "Tidak semua riwayat rekomendasi berhasil dipulihkan. " +
        "Transaksi dibatalkan agar data tetap konsisten."
    );
  }
  // Nonaktifkan riwayat NULL pengganti yang dibuat
  // setelah proses carry-forward tahunan.
  // Data tetap disimpan sebagai riwayat.
  const deactivateReplacementHistoryResult = await client.query(
    `
  UPDATE public.recommendation_quarter_history AS successor
  SET
    is_active = FALSE,
    updated_at = CURRENT_TIMESTAMP
  FROM public.recommendation_year_carry_forward yf
  WHERE yf.source_year = $1
    AND yf.target_year = $2
    AND successor.recommendation_id = yf.recommendation_id
    AND successor.tahun_periode = yf.target_year
    AND successor.id <> yf.target_history_id
    AND successor.triwulan IS NULL
    AND successor.is_active = TRUE
    AND successor.is_finalized = FALSE
    AND successor.follow_up_status
      IS NOT DISTINCT FROM yf.applied_follow_up_status
    AND successor.saldo_status
      IS NOT DISTINCT FROM yf.applied_saldo_status
    AND successor.capaian
      IS NOT DISTINCT FROM yf.applied_capaian
    AND successor.carry_forward_from_year
      IS NOT DISTINCT FROM yf.source_year
    AND successor.carry_forward_from_quarter
      IS NOT DISTINCT FROM yf.source_quarter
    AND successor.is_folder_fallback = FALSE
    AND successor.folder_fallback_applied_at IS NULL
  RETURNING successor.id
  `,
    [year, targetYear]
  );

  // =====================================================
  // 5. PULIHKAN POSISI FOLDER
  // =====================================================
  const folderTrackingResult = await client.query(
    `
    SELECT *
    FROM public.recommendation_year_folder_carry_forward
    WHERE source_year = $1
      AND target_year = $2
    ORDER BY id DESC
    FOR UPDATE
    `,
    [year, targetYear]
  );

  let folderRestored = 0;
  let folderDeleted = 0;

  for (const record of folderTrackingResult.rows) {
    // Folder yang dibuat oleh finalisasi tahunan dihapus kembali.
    if (record.action_type === "CREATED") {
      const result = await client.query(
        `
        DELETE FROM public.recommendation_folder_quarter
        WHERE source = $1
          AND category = $2
          AND lha_number = $3
          AND tahun_periode = $4
          AND triwulan IS NOT DISTINCT FROM $5
          AND triwulan_aktif IS NOT DISTINCT FROM $6
          AND TO_CHAR(
            updated_at AT TIME ZONE 'UTC',
            'YYYY-MM-DD HH24:MI:SS.US'
          ) = $7
        RETURNING id
        `,
        [
          record.source,
          record.category,
          record.lha_number,
          targetYear,
          record.applied_triwulan,
          record.applied_triwulan_aktif,
          record.target_folder_updated_at,
        ]
      );

      if (Number(result.rowCount ?? 0) === 0) {
        const stillExists = await client.query(
          `
          SELECT
  id,
  triwulan,
  triwulan_aktif
          FROM public.recommendation_folder_quarter
          WHERE source = $1
            AND category = $2
            AND lha_number = $3
            AND tahun_periode = $4
          LIMIT 1
          `,
          [record.source, record.category, record.lha_number, targetYear]
        );

        const currentFolder = stillExists.rows[0];

        if (currentFolder) {
          const sengajaBelumDitentukan =
            currentFolder.triwulan === null &&
            currentFolder.triwulan_aktif === null;

          if (!sengajaBelumDitentukan) {
            throw new Error(
              `Folder ${record.lha_number} berubah saat pembatalan. ` +
                `Transaksi dihentikan agar perubahan manual tidak tertimpa.`
            );
          }

          console.log(
            `Folder ${record.lha_number} tetap dipertahankan sebagai Belum Ditentukan.`
          );
        }
      }

      folderDeleted += Number(result.rowCount ?? 0);
    }

    // Folder yang sebelumnya sudah ada dikembalikan ke posisi awal.
    else if (record.action_type === "UPDATED") {
      const result = await client.query(
        `
        UPDATE public.recommendation_folder_quarter
        SET
          triwulan = $1,
          triwulan_aktif = $2,
          updated_at = CURRENT_TIMESTAMP
        WHERE source = $3
          AND category = $4
          AND lha_number = $5
          AND tahun_periode = $6
          AND triwulan IS NOT DISTINCT FROM $7
          AND triwulan_aktif IS NOT DISTINCT FROM $8
          AND TO_CHAR(
            updated_at AT TIME ZONE 'UTC',
            'YYYY-MM-DD HH24:MI:SS.US'
          ) = $9
        RETURNING id
        `,
        [
          record.previous_triwulan,
          record.previous_triwulan_aktif,
          record.source,
          record.category,
          record.lha_number,
          targetYear,
          record.applied_triwulan,
          record.applied_triwulan_aktif,
          record.target_folder_updated_at,
        ]
      );

      if (Number(result.rowCount ?? 0) === 0) {
        throw new Error(
          `Posisi folder ${record.lha_number} gagal dipulihkan. ` +
            `Transaksi dibatalkan agar data tetap konsisten.`
        );
      }

      folderRestored += Number(result.rowCount ?? 0);
    }
  }

  // =====================================================
  // 6. HAPUS TRACKING FINALISASI TAHUNAN
  // =====================================================
  const deletedRecommendationTracking = await client.query(
    `
    DELETE FROM public.recommendation_year_carry_forward
    WHERE source_year = $1
      AND target_year = $2
    `,
    [year, targetYear]
  );

  const deletedFolderTracking = await client.query(
    `
    DELETE FROM public.recommendation_year_folder_carry_forward
    WHERE source_year = $1
      AND target_year = $2
    `,
    [year, targetYear]
  );

  // Hapus status finalisasi tahun sumber.
  // Snapshot triwulan tidak disentuh.
  await client.query(
    `
    DELETE FROM public.dashboard_capaian_tahun_finalisasi
    WHERE tahun = $1
    `,
    [year]
  );

  return {
    tahun_asal: year,
    tahun_tujuan: targetYear,
    rekomendasi_dipulihkan: Number(restoreHistoryResult.rowCount ?? 0),
    tracking_rekomendasi_dihapus: Number(
      deletedRecommendationTracking.rowCount ?? 0
    ),
    posisi_folder_dipulihkan: folderRestored,
    folder_yang_dihapus: folderDeleted,
    tracking_folder_dihapus: Number(deletedFolderTracking.rowCount ?? 0),
    snapshot_triwulan_tetap: true,
  };
}

// DELETE: membatalkan finalisasi secara berantai.
// Semua finalisasi pada triwulan terpilih dan setelahnya
// ikut dibatalkan, termasuk tahun berikutnya jika terdampak.
export async function DELETE(request: Request) {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await ensureQuarterHistoryTable();
    await ensureQuarterSnapshotTable();
    await ensureCarryForwardTrackingTable();
    await ensureYearFinalizationTable();

    const body = await request.json();
    const year = Number(body.year);

    // Validasi tahun.
    if (!Number.isInteger(year) || year < 1900 || year > 9998) {
      return NextResponse.json(
        {
          ok: false,
          message: "Tahun periode tidak valid.",
        },
        { status: 400 }
      );
    }

    // ================================================
    // PEMBATALAN FINALISASI TAHUNAN
    // ================================================
    if (body.action === "BATALKAN_FINALISASI_TAHUN") {
      if (year >= 9998) {
        return NextResponse.json(
          {
            ok: false,
            message: "Tahun tujuan tidak valid.",
          },
          { status: 400 }
        );
      }

      await client.query("BEGIN");
      transactionStarted = true;

      await lockFinalizationYears(client, [year, year + 1]);

      const data = await rollbackYearFinalization(client, year);

      await client.query("COMMIT");
      transactionStarted = false;

      return NextResponse.json({
        ok: true,
        message: `Finalisasi tahunan ${year} berhasil dibatalkan.`,
        data,
      });
    }

    // ================================================
    // PEMBATALAN FINALISASI TRIWULAN
    // ================================================
    const quarter = Number(body.triwulan);

    if (!Number.isInteger(quarter) || quarter < 1 || quarter > 4) {
      return NextResponse.json(
        {
          ok: false,
          message: "Pilihan triwulan tidak valid.",
        },
        { status: 400 }
      );
    }

    await client.query("BEGIN");
    transactionStarted = true;

    // Kunci tahun awal terlebih dahulu.
    // Ini mencegah proses finalisasi yang menyentuh tahun tersebut
    // mengubah data ketika daftar periode terdampak sedang dihitung.
    await lockFinalizationYears(client, [year, year + 1]);

    // Tentukan tahun terakhir yang memiliki snapshot atau
    // catatan carry-forward agar semua periode terdampak terkunci.
    const maxYearResult = await client.query(
      `
      SELECT GREATEST(
        $1::INTEGER,
        COALESCE(
          (SELECT MAX(tahun)
           FROM public.dashboard_capaian_triwulan),
          $1::INTEGER
        ),
        COALESCE(
          (SELECT MAX(source_year)
           FROM public.recommendation_quarter_carry_forward),
          $1::INTEGER
        ),
        COALESCE(
          (SELECT MAX(target_year)
           FROM public.recommendation_quarter_carry_forward),
          $1::INTEGER
        ),
        COALESCE(
          (SELECT MAX(source_year)
           FROM public.recommendation_folder_carry_forward),
          $1::INTEGER
        ),
        COALESCE(
          (SELECT MAX(target_year)
           FROM public.recommendation_folder_carry_forward),
          $1::INTEGER
        )
        ,
COALESCE(
  (SELECT MAX(tahun)
   FROM public.dashboard_capaian_tahun_finalisasi),
  $1::INTEGER
),
COALESCE(
  (SELECT MAX(tahun_tujuan)
   FROM public.dashboard_capaian_tahun_finalisasi),
  $1::INTEGER
),
COALESCE(
  (SELECT MAX(source_year)
   FROM public.recommendation_year_carry_forward),
  $1::INTEGER
),
COALESCE(
  (SELECT MAX(target_year)
   FROM public.recommendation_year_carry_forward),
  $1::INTEGER
),
COALESCE(
  (SELECT MAX(source_year)
   FROM public.recommendation_year_folder_carry_forward),
  $1::INTEGER
),
COALESCE(
  (SELECT MAX(target_year)
   FROM public.recommendation_year_folder_carry_forward),
  $1::INTEGER
)
      ) AS max_year
      `,
      [year]
    );

    const maxYear = Number(maxYearResult.rows[0]?.max_year ?? year);

    // Kunci seluruh tahun yang terdampak rollback.
    // Termasuk satu tahun setelah tahun terakhir untuk
    // menghindari konflik dengan proses finalisasi lintas tahun.
    const yearsToLock = Array.from(
      { length: Math.max(1, maxYear - year + 2) },
      (_, index) => year + index
    );

    await lockFinalizationYears(client, yearsToLock);

    // Kunci seluruh periode triwulan yang akan terkena rollback.
    for (let lockYear = year; lockYear <= maxYear; lockYear++) {
      const firstQuarter = lockYear === year ? quarter : 1;

      for (let lockQuarter = firstQuarter; lockQuarter <= 4; lockQuarter++) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `${lockYear}:${lockQuarter}`,
        ]);
      }
    }
    // Cegah pembatalan triwulan jika masih ada
    // finalisasi tahunan pada tahun tersebut atau tahun setelahnya.
    const annualFinalizationConflict = await client.query(
      `
  SELECT tahun
  FROM public.dashboard_capaian_tahun_finalisasi
  WHERE tahun >= $1
  ORDER BY tahun ASC
  LIMIT 1
  FOR UPDATE
  `,
      [year]
    );

    if (annualFinalizationConflict.rows.length > 0) {
      const finalizedYear = Number(annualFinalizationConflict.rows[0].tahun);

      throw new Error(
        `Pembatalan triwulan tidak dapat dilakukan karena finalisasi tahunan tahun ${finalizedYear} masih aktif. Batalkan finalisasi tahunan terlebih dahulu.`
      );
    }

    // Pastikan triwulan yang dipilih memang sudah difinalisasi.
    const snapshotResult = await client.query(
      `
      SELECT id
      FROM public.dashboard_capaian_triwulan
      WHERE tahun = $1
        AND triwulan = $2
        AND is_finalized = TRUE
      FOR UPDATE
      `,
      [year, quarter]
    );

    if (snapshotResult.rows.length === 0) {
      throw new Error(`TW${quarter} tahun ${year} belum difinalisasi.`);
    }

    // =====================================================
    // 1. NONAKTIFKAN RIWAYAT HASIL CARRY-FORWARD
    //    DARI PERIODE TERPILIH DAN PERIODE SETELAHNYA
    // =====================================================

    const restoredHistoryIds: string[] = [];

    // =====================================================
    // 1. NONAKTIFKAN RIWAYAT YANG DIBUAT CARRY-FORWARD
    // =====================================================

    const createdResult = await client.query(
      `
  UPDATE public.recommendation_quarter_history h
  SET
    is_active = FALSE,
    is_finalized = FALSE,
    carry_forward_from_year = cf.previous_carry_forward_from_year,
    carry_forward_from_quarter = cf.previous_carry_forward_from_quarter,
    updated_at = CURRENT_TIMESTAMP
  FROM public.recommendation_quarter_carry_forward cf
  WHERE cf.target_history_id = h.id
    AND cf.action_type = 'CREATED'
    AND (
      cf.source_year > $1
      OR (
        cf.source_year = $1
        AND cf.source_quarter >= $2
      )
    )
    AND h.carry_forward_from_year = cf.source_year
    AND h.carry_forward_from_quarter = cf.source_quarter
  RETURNING h.id
  `,
      [year, quarter]
    );

    restoredHistoryIds.push(...createdResult.rows.map((row) => String(row.id)));

    // =====================================================
    // 2. PULIHKAN RIWAYAT YANG SEBELUMNYA SUDAH ADA
    // =====================================================

    const reactivatedResult = await client.query(
      `
  UPDATE public.recommendation_quarter_history h
  SET
    follow_up_status = CASE
      WHEN h.follow_up_status
        IS NOT DISTINCT FROM cf.applied_follow_up_status
      THEN cf.previous_follow_up_status
      ELSE h.follow_up_status
    END,

    saldo_status = CASE
      WHEN h.saldo_status
        IS NOT DISTINCT FROM cf.applied_saldo_status
      THEN cf.previous_saldo_status
      ELSE h.saldo_status
    END,

    capaian = CASE
      WHEN h.capaian
        IS NOT DISTINCT FROM cf.applied_capaian
      THEN cf.previous_capaian
      ELSE h.capaian
    END,

    is_active = FALSE,
    is_finalized = FALSE,

    carry_forward_from_year =
      cf.previous_carry_forward_from_year,

    carry_forward_from_quarter =
      cf.previous_carry_forward_from_quarter,

    updated_at = CURRENT_TIMESTAMP

  FROM public.recommendation_quarter_carry_forward cf

  WHERE cf.target_history_id = h.id
    AND cf.action_type = 'REACTIVATED'
    AND (
      cf.source_year > $1
      OR (
        cf.source_year = $1
        AND cf.source_quarter >= $2
      )
    )
    AND h.carry_forward_from_year = cf.source_year
    AND h.carry_forward_from_quarter = cf.source_quarter

  RETURNING h.id
  `,
      [year, quarter]
    );

    restoredHistoryIds.push(
      ...reactivatedResult.rows.map((row) => String(row.id))
    );

    // =====================================================
    // 3. PEMULIHAN RIWAYAT YANG TRACKING-NYA SUDAH HILANG
    // =====================================================

    const untrackedCarryForwardResult = await client.query(
      `
  UPDATE public.recommendation_quarter_history h
  SET
    is_active = FALSE,
    is_finalized = FALSE,
    carry_forward_from_year = NULL,
    carry_forward_from_quarter = NULL,
    updated_at = CURRENT_TIMESTAMP

  WHERE h.is_active = TRUE
    AND h.is_folder_fallback = FALSE
    AND h.carry_forward_from_year IS NOT NULL
    AND h.carry_forward_from_quarter IS NOT NULL

    AND (
      h.carry_forward_from_year > $1
      OR (
        h.carry_forward_from_year = $1
        AND h.carry_forward_from_quarter >= $2
      )
    )

    AND NOT EXISTS (
      SELECT 1
      FROM public.recommendation_quarter_carry_forward cf
      WHERE cf.target_history_id = h.id
        AND cf.source_year = h.carry_forward_from_year
        AND cf.source_quarter = h.carry_forward_from_quarter
    )
    -- Lindungi riwayat yang dibuat oleh finalisasi tahunan.
AND NOT EXISTS (
  SELECT 1
  FROM public.recommendation_year_carry_forward yf
  WHERE yf.target_history_id = h.id
    AND yf.source_year = h.carry_forward_from_year
    AND yf.target_year = h.tahun_periode
)

    AND EXISTS (
      SELECT 1
      FROM public.recommendation_quarter_history sh
      WHERE sh.recommendation_id = h.recommendation_id
        AND sh.tahun_periode = h.carry_forward_from_year
        AND sh.triwulan = h.carry_forward_from_quarter
    )

  RETURNING h.id
  `,
      [year, quarter]
    );

    restoredHistoryIds.push(
      ...untrackedCarryForwardResult.rows.map((row) => String(row.id))
    );

    // =====================================================
    // 3. HAPUS RIWAYAT FALLBACK OTOMATIS YANG BELUM DIEDIT
    // =====================================================

    const fallbackDeleteResult = await client.query(
      `
      DELETE FROM public.recommendation_quarter_history h
      WHERE (
        h.tahun_periode > $1
        OR (
          h.tahun_periode = $1
          AND h.triwulan >= $2
        )
      )
        AND h.is_folder_fallback = TRUE
        AND h.is_active = TRUE
        AND h.folder_fallback_applied_at IS NOT NULL
        AND h.updated_at = h.folder_fallback_applied_at
      `,
      [year, quarter]
    );

    // =====================================================
    // 4. KEMBALIKAN STATUS FINALISASI RIWAYAT YANG TERSISA
    // =====================================================

    const sourceResult = await client.query(
      `
      UPDATE public.recommendation_quarter_history
      SET
        is_finalized = FALSE,
        updated_at = CURRENT_TIMESTAMP
      WHERE (
        tahun_periode > $1
        OR (
          tahun_periode = $1
          AND triwulan >= $2
        )
      )
        AND is_active = TRUE
        AND is_finalized = TRUE
      `,
      [year, quarter]
    );

    // =====================================================
    // 5. PULIHKAN POSISI FOLDER KE TRIWULAN YANG SEMESTINYA
    // =====================================================
    // Kolom triwulan menyimpan posisi awal/manual folder.
    // Carry-forward hanya mengubah triwulan_aktif.
    // TW1 dibatalkan: folder kembali ke posisi awal.
    // TW2 dibatalkan: folder bawaan TW1 kembali ke TW2.
    // Folder yang diubah manual tetap dipertahankan karena
    // nilai triwulan dan triwulan_aktif-nya sudah sama.

    // =====================================================
    // 5. PULIHKAN POSISI FOLDER BERDASARKAN TRACKING
    // =====================================================

    const folderTrackingResult = await client.query(
      `
  SELECT *
  FROM public.recommendation_folder_carry_forward
  WHERE (
    source_year > $1
    OR (
      source_year = $1
      AND source_quarter >= $2
    )
  )
  ORDER BY
    source_year DESC,
    source_quarter DESC,
    target_year DESC,
    target_quarter DESC,
    id DESC
  FOR UPDATE
  `,
      [year, quarter]
    );

    // Kelompokkan berdasarkan folder dan tahun tujuan.
    const folderGroups = new Map<
      string,
      (typeof folderTrackingResult.rows)[number][]
    >();

    for (const item of folderTrackingResult.rows) {
      const key = JSON.stringify([
        item.target_year,
        item.source,
        item.category,
        item.lha_number,
      ]);

      if (!folderGroups.has(key)) {
        folderGroups.set(key, []);
      }

      folderGroups.get(key)!.push(item);
    }

    let folderRestored = 0;
    let folderDeleted = 0;
    let folderSkipped = 0;
    const restoredFolderTrackingIds: string[] = [];
    const restoredFolderIdentities: Array<{
      targetYear: number;
      source: string;
      category: string;
      lhaNumber: string;
    }> = [];

    const sameQuarterValue = (a: unknown, b: unknown): boolean => {
      if (a === null || a === undefined) {
        return b === null || b === undefined;
      }

      if (b === null || b === undefined) {
        return false;
      }

      return Number(a) === Number(b);
    };

    // Proses setiap folder secara terpisah.
    for (const records of folderGroups.values()) {
      // Data pertama adalah perubahan carry-forward terbaru.
      const latest = records[0];

      const folderResult = await client.query(
        `
    SELECT
      id,
      triwulan,
      triwulan_aktif,
      TO_CHAR(
        updated_at AT TIME ZONE 'UTC',
        'YYYY-MM-DD HH24:MI:SS.US'
      ) AS updated_at_text
    FROM public.recommendation_folder_quarter
    WHERE source = $1
      AND category = $2
      AND lha_number = $3
      AND tahun_periode = $4
    FOR UPDATE
    `,
        [latest.source, latest.category, latest.lha_number, latest.target_year]
      );

      if (folderResult.rows.length === 0) {
        folderSkipped++;
        continue;
      }

      let current = folderResult.rows[0];

      // Pastikan posisi terakhir belum diubah manual.
      const latestPositionMatches =
        sameQuarterValue(current.triwulan, latest.applied_triwulan) &&
        sameQuarterValue(current.triwulan_aktif, latest.applied_triwulan_aktif);

      const latestTimestampMatches =
        String(current.updated_at_text) ===
        String(latest.target_folder_updated_at);

      if (!latestPositionMatches || !latestTimestampMatches) {
        folderSkipped++;
        continue;
      }

      // Kembalikan perubahan dari yang terbaru ke yang terlama.
      for (const record of records) {
        if (!current) break;

        const positionMatches =
          sameQuarterValue(current.triwulan, record.applied_triwulan) &&
          sameQuarterValue(
            current.triwulan_aktif,
            record.applied_triwulan_aktif
          );

        // Jika posisi tidak cocok, berarti ada perubahan lain.
        // Jangan menimpa posisi folder tersebut.
        if (!positionMatches) {
          folderSkipped++;
          break;
        }

        // Folder ini awalnya dibuat oleh carry-forward.
        if (record.action_type === "CREATED") {
          const deleteResult = await client.query(
            `
        DELETE FROM public.recommendation_folder_quarter
        WHERE source = $1
          AND category = $2
          AND lha_number = $3
          AND tahun_periode = $4
          AND triwulan IS NOT DISTINCT FROM $5
          AND triwulan_aktif IS NOT DISTINCT FROM $6
        RETURNING id
        `,
            [
              record.source,
              record.category,
              record.lha_number,
              record.target_year,
              record.applied_triwulan,
              record.applied_triwulan_aktif,
            ]
          );

          if (Number(deleteResult.rowCount ?? 0) > 0) {
            folderDeleted++;
            restoredFolderTrackingIds.push(String(record.id));
            restoredFolderIdentities.push({
              targetYear: Number(record.target_year),
              source: record.source,
              category: record.category,
              lhaNumber: record.lha_number,
            });
            current = null;
          } else {
            folderSkipped++;
          }
          break;
        }

        // Folder sebelumnya sudah ada dan hanya posisinya berubah.
        if (record.action_type === "UPDATED") {
          const updateResult = await client.query(
            `
        UPDATE public.recommendation_folder_quarter
        SET
          triwulan = $1,
          triwulan_aktif = $2,
          updated_at = CURRENT_TIMESTAMP
        WHERE source = $3
          AND category = $4
          AND lha_number = $5
          AND tahun_periode = $6
          AND triwulan IS NOT DISTINCT FROM $7
          AND triwulan_aktif IS NOT DISTINCT FROM $8
        RETURNING
          id,
          triwulan,
          triwulan_aktif,
          TO_CHAR(
            updated_at AT TIME ZONE 'UTC',
            'YYYY-MM-DD HH24:MI:SS.US'
          ) AS updated_at_text
        `,
            [
              record.previous_triwulan,
              record.previous_triwulan_aktif,
              record.source,
              record.category,
              record.lha_number,
              record.target_year,
              record.applied_triwulan,
              record.applied_triwulan_aktif,
            ]
          );

          if (updateResult.rows.length === 0) {
            folderSkipped++;
            break;
          }

          current = updateResult.rows[0];
          folderRestored++;

          restoredFolderTrackingIds.push(String(record.id));
          restoredFolderIdentities.push({
            targetYear: Number(record.target_year),
            source: record.source,
            category: record.category,
            lhaNumber: record.lha_number,
          });
        }
      }
    }
    // =====================================================
    // PEMULIHAN CADANGAN FOLDER TANPA TRACKING
    // Jangan sentuh folder yang masih memiliki tracking.
    // =====================================================

    const folderFallbackRestoreResult = await client.query(
      `
  UPDATE public.recommendation_folder_quarter f
  SET
    triwulan_aktif = CASE
      WHEN f.tahun_periode = $1
      THEN GREATEST(
        f.triwulan,
        LEAST(f.triwulan_aktif, $2::SMALLINT)
      )
      ELSE f.triwulan
    END,
    updated_at = CURRENT_TIMESTAMP
  WHERE f.tahun_periode >= $1
    AND f.triwulan IS NOT NULL
    AND f.triwulan_aktif IS NOT NULL
    AND f.triwulan_aktif > CASE
      WHEN f.tahun_periode = $1
      THEN GREATEST(
        f.triwulan,
        LEAST(f.triwulan_aktif, $2::SMALLINT)
      )
      ELSE f.triwulan
    END
    AND NOT EXISTS (
      SELECT 1
      FROM public.recommendation_folder_carry_forward cf
      WHERE cf.target_year = f.tahun_periode
        AND cf.source = f.source
        AND cf.category = f.category
        AND cf.lha_number = f.lha_number
        AND (
          cf.source_year > $1
          OR (
            cf.source_year = $1
            AND cf.source_quarter >= $2
          )
        )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.recommendation_year_folder_carry_forward yf
      WHERE yf.target_year = f.tahun_periode
        AND yf.source = f.source
        AND yf.category = f.category
        AND yf.lha_number = f.lha_number
        AND yf.target_year >= $1
    )
  RETURNING
    f.lha_number,
    f.tahun_periode,
    f.triwulan,
    f.triwulan_aktif
  `,
      [year, quarter]
    );
    // Sinkronkan timestamp tracking tahunan apabila riwayat
    // sudah kembali ke kondisi hasil finalisasi tahunan.
    await client.query(
      `
  UPDATE public.recommendation_year_carry_forward yf
  SET target_history_updated_at = h.updated_at
  FROM public.recommendation_quarter_history h
  WHERE h.id = yf.target_history_id
    AND yf.target_year >= $1
    AND h.is_active = TRUE
    AND h.is_finalized = FALSE
    AND h.follow_up_status IS NOT DISTINCT FROM yf.applied_follow_up_status
    AND h.saldo_status IS NOT DISTINCT FROM yf.applied_saldo_status
    AND h.capaian IS NOT DISTINCT FROM yf.applied_capaian
    AND h.carry_forward_from_year IS NOT DISTINCT FROM yf.source_year
    AND h.carry_forward_from_quarter
      IS NOT DISTINCT FROM yf.source_quarter
    AND h.is_folder_fallback = FALSE
    AND h.folder_fallback_applied_at IS NULL
  `,
      [year]
    );

    // Sinkronkan timestamp folder tahunan yang berhasil
    // dipulihkan oleh pembatalan finalisasi triwulan.
    for (const folder of restoredFolderIdentities) {
      await client.query(
        `
    UPDATE public.recommendation_year_folder_carry_forward yf
    SET target_folder_updated_at = TO_CHAR(
      f.updated_at AT TIME ZONE 'UTC',
      'YYYY-MM-DD HH24:MI:SS.US'
    )
    FROM public.recommendation_folder_quarter f
    WHERE f.source = $1
      AND f.category = $2
      AND f.lha_number = $3
      AND f.tahun_periode = $4
      AND yf.source = f.source
      AND yf.category = f.category
      AND yf.lha_number = f.lha_number
      AND yf.target_year = f.tahun_periode
      AND yf.target_year >= $5
      AND f.triwulan IS NOT DISTINCT FROM yf.applied_triwulan
      AND f.triwulan_aktif IS NOT DISTINCT FROM yf.applied_triwulan_aktif
    `,
        [
          folder.source,
          folder.category,
          folder.lhaNumber,
          folder.targetYear,
          year,
        ]
      );
    }

    // =====================================================
    // 6. HAPUS CATATAN CARRY-FORWARD YANG SUDAH DI-ROLLBACK
    // =====================================================

    const trackingDeleteResult =
      restoredHistoryIds.length > 0
        ? await client.query(
            `
        DELETE FROM public.recommendation_quarter_carry_forward
        WHERE target_history_id = ANY($1::BIGINT[])
        RETURNING id
        `,
            [restoredHistoryIds]
          )
        : { rowCount: 0 };
    const folderTrackingDeleteResult =
      restoredFolderTrackingIds.length > 0
        ? await client.query(
            `
          DELETE FROM public.recommendation_folder_carry_forward
          WHERE id = ANY($1::BIGINT[])
          RETURNING id
          `,
            [restoredFolderTrackingIds]
          )
        : { rowCount: 0 };

    // =====================================================
    // 7. HAPUS SNAPSHOT FINALISASI PERIODE TERDAMPAK
    // =====================================================

    const snapshotDeleteResult = await client.query(
      `
      DELETE FROM public.dashboard_capaian_triwulan
      WHERE (
        tahun > $1
        OR (
          tahun = $1
          AND triwulan >= $2
        )
      )
        AND is_finalized = TRUE
      `,
      [year, quarter]
    );

    await client.query("COMMIT");
    transactionStarted = false;

    return NextResponse.json({
      ok: true,
      message:
        `Finalisasi TW${quarter} tahun ${year} dan seluruh periode setelahnya ` +
        `yang terdampak berhasil dibatalkan.`,
      data: {
        riwayat_otomatis_dinonaktifkan:
          Number(createdResult.rowCount ?? 0) +
          Number(reactivatedResult.rowCount ?? 0) +
          Number(untrackedCarryForwardResult.rowCount ?? 0),

        riwayat_final_dikembalikan: Number(sourceResult.rowCount ?? 0),

        riwayat_folder_otomatis_dihapus: Number(
          fallbackDeleteResult.rowCount ?? 0
        ),

        catatan_carry_forward_dibatalkan: Number(
          trackingDeleteResult.rowCount ?? 0
        ),

        snapshot_dihapus: Number(snapshotDeleteResult.rowCount ?? 0),

        posisi_folder_dipulihkan: folderRestored,
        folder_otomatis_dihapus: folderDeleted,
        folder_yang_dilewati: folderSkipped,

        tracking_folder_dibatalkan: Number(
          folderTrackingDeleteResult.rowCount ?? 0
        ),
        riwayat_carry_forward_tanpa_tracking: Number(
          untrackedCarryForwardResult.rowCount ?? 0
        ),

        posisi_folder_tanpa_tracking: Number(
          folderFallbackRestoreResult.rowCount ?? 0
        ),
      },
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("ROLLBACK PEMBATALAN ERROR:", rollbackError);
      }
    }

    console.error("PEMBATALAN FINALISASI ERROR:", error);

    return NextResponse.json(
      {
        ok: false,
        message:
          error instanceof Error
            ? error.message
            : "Gagal membatalkan finalisasi triwulan.",
      },
      { status: 400 }
    );
  } finally {
    client.release();
  }
}
// PUT: menyimpan rumus, capaian manual, atau pengaturan indeks.
export async function PUT(request: Request) {
  try {
    await ensureCapaianColumns();
    await ensureCapaianPeriodeTable();

    const body = await request.json();
    const { searchParams } = new URL(request.url);

    const requestedYear = body.year ?? searchParams.get("year");

    const yearText =
      requestedYear === null || requestedYear === undefined
        ? String(new Date().getFullYear())
        : String(requestedYear);

    const settingsYear = Number(yearText);

    if (
      !/^\d{4}$/.test(yearText) ||
      !Number.isInteger(settingsYear) ||
      settingsYear < 1900 ||
      settingsYear > 9998
    ) {
      return NextResponse.json(
        {
          ok: false,
          message: "Tahun periode tidak valid.",
        },
        { status: 400 }
      );
    }

    // Pastikan baris pengaturan untuk periode terpilih tersedia.
    await getOrCreateCapaian(settingsYear);

    // =====================================================
    // SIMPAN RUMUS TRIWULAN SECARA TERPISAH
    // =====================================================

    const quarterFormulaColumns = {
      rumus_triwulan_1: "rumus_triwulan_1",
      rumus_triwulan_2: "rumus_triwulan_2",
      rumus_triwulan_3: "rumus_triwulan_3",
      rumus_triwulan_4: "rumus_triwulan_4",
    } as const;

    const quarterFormulaKey = (
      Object.keys(quarterFormulaColumns) as Array<
        keyof typeof quarterFormulaColumns
      >
    ).find((key) => body[key] !== undefined);

    if (quarterFormulaKey) {
      const rumusTriwulan = String(body[quarterFormulaKey] ?? "").trim();

      if (!rumusTriwulan) {
        return NextResponse.json(
          {
            ok: false,
            message: "Rumus triwulan tidak boleh kosong.",
          },
          { status: 400 }
        );
      }

      await getOrCreateRumus();

      try {
        const hasilUji = hitungRumusIndeks(
          normalizePercentLiterals(rumusTriwulan),
          {
            capaian: 0.5,
            saldo: 10,
            belum_tl: 3,
            tl_belum_tuntas: 3,
            tl_sudah_tuntas: 4,
          }
        );

        if (!Number.isFinite(hasilUji)) {
          throw new Error("Hasil rumus bukan angka yang valid.");
        }
      } catch (error) {
        return NextResponse.json(
          {
            ok: false,
            message: "Rumus triwulan tidak valid.",
            error:
              error instanceof Error
                ? error.message
                : "Rumus tidak dapat dihitung.",
          },
          { status: 400 }
        );
      }
      const column = quarterFormulaColumns[quarterFormulaKey];

      await pool.query(
        `
    UPDATE public.pengaturan_rumus_capaian
    SET
      ${column} = $1,
      versi = versi + 1,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = 1
    `,
        [rumusTriwulan]
      );

      return NextResponse.json({
        success: true,
        year: settingsYear,
        message: "Rumus Triwulan berhasil disimpan.",
      });
    }

    // =====================================================
    // 1. SIMPAN RUMUS
    // Rumus tetap berlaku global, sedangkan mode indeks
    // hanya diubah untuk periode terpilih.
    // =====================================================
    if (body.rumus_persentase_saldo !== undefined) {
      const rumusPersentaseSaldo = String(
        body.rumus_persentase_saldo ?? ""
      ).trim();

      if (!rumusPersentaseSaldo) {
        return NextResponse.json(
          {
            ok: false,
            message: "Rumus Persentase Saldo tidak boleh kosong.",
          },
          { status: 400 }
        );
      }

      await getOrCreateRumus();

      try {
        const hasilUji = hitungRumusIndeks(
          normalizePercentLiterals(rumusPersentaseSaldo),
          {
            capaian: 0.5,
            saldo: 10,
            total_rekomendasi: 10,
            masuk_saldo: 5,
            tl_belum_tuntas: 3,
            tl_sudah_tuntas: 4,
          }
        );

        if (!Number.isFinite(hasilUji)) {
          throw new Error("Hasil rumus bukan angka yang valid.");
        }
      } catch (error) {
        return NextResponse.json(
          {
            ok: false,
            message: "Rumus Persentase Saldo tidak valid.",
            error:
              error instanceof Error
                ? error.message
                : "Rumus tidak dapat dihitung.",
          },
          { status: 400 }
        );
      }

      await pool.query(
        `
        UPDATE public.pengaturan_rumus_capaian
        SET
          rumus_persentase_saldo = $1,
          versi = versi + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = 1
        `,
        [rumusPersentaseSaldo]
      );

      return NextResponse.json({
        ok: true,
        year: settingsYear,
        message: "Rumus Persentase Saldo berhasil disimpan.",
      });
    }

    // SIMPAN RUMUS CAPAIAN SAJA
    if (body.rumus_capaian !== undefined && body.rumus_indeks === undefined) {
      const rumusCapaian = String(body.rumus_capaian ?? "").trim();

      if (!rumusCapaian) {
        return NextResponse.json(
          {
            ok: false,
            message: "Rumus Capaian tidak boleh kosong.",
          },
          { status: 400 }
        );
      }

      await getOrCreateRumus();

      try {
        const hasilUji = hitungRumusIndeks(
          normalizePercentLiterals(rumusCapaian),
          {
            capaian: 0.5,
            saldo: 10,
            tl_belum_tuntas: 3,
            tl_sudah_tuntas: 4,
            belum_tl: 3,
          }
        );

        if (!Number.isFinite(hasilUji)) {
          throw new Error("Hasil rumus bukan angka yang valid.");
        }
      } catch (error) {
        return NextResponse.json(
          {
            ok: false,
            message: "Rumus Capaian tidak valid.",
            error:
              error instanceof Error
                ? error.message
                : "Rumus tidak dapat dihitung.",
          },
          { status: 400 }
        );
      }

      await pool.query(
        `
            UPDATE public.pengaturan_rumus_capaian
            SET
              rumus_capaian = $1,
              versi = versi + 1,
              updated_at = CURRENT_TIMESTAMP
            WHERE id = 1
            `,
        [rumusCapaian]
      );

      return NextResponse.json({
        ok: true,
        year: settingsYear,
        message: "Rumus Capaian berhasil disimpan.",
      });
    }
    // =====================================================
    // SIMPAN RUMUS INDEKS CAPAIAN SAJA
    // Tidak mengubah rumus Capaian atau Persentase Saldo.
    // =====================================================

    if (body.rumus_indeks !== undefined && body.rumus_capaian === undefined) {
      const rumusIndeks = String(body.rumus_indeks ?? "").trim();

      if (!rumusIndeks) {
        return NextResponse.json(
          {
            ok: false,
            message: "Rumus Indeks Capaian tidak boleh kosong.",
          },
          { status: 400 }
        );
      }

      await getOrCreateRumus();

      try {
        const hasilUji = hitungRumusIndeks(rumusIndeks, {
          capaian: 0.5,
          saldo: 10,
          tl_belum_tuntas: 3,
          tl_sudah_tuntas: 4,
        });

        if (!Number.isFinite(hasilUji)) {
          throw new Error("Hasil rumus bukan angka yang valid.");
        }
      } catch (error) {
        return NextResponse.json(
          {
            ok: false,
            message: "Rumus Indeks Capaian tidak valid.",
            error:
              error instanceof Error
                ? error.message
                : "Rumus tidak dapat dihitung.",
          },
          { status: 400 }
        );
      }

      await pool.query(
        `
        UPDATE public.pengaturan_rumus_capaian
        SET
          rumus_indeks = $1,
          versi = versi + 1,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = 1
        `,
        [rumusIndeks]
      );

      await pool.query(
        `
        UPDATE public.dashboard_capaian_periode
        SET
          indeks_capaian_mode = 'OTOMATIS',
          updated_at = CURRENT_TIMESTAMP
        WHERE tahun = $1
        `,
        [settingsYear]
      );

      return NextResponse.json({
        ok: true,
        year: settingsYear,
        message: "Rumus Indeks Capaian berhasil disimpan.",
      });
    }
    if (body.rumus_capaian !== undefined || body.rumus_indeks !== undefined) {
      const rumusCapaian = String(body.rumus_capaian ?? "").trim();

      const rumusIndeks = String(body.rumus_indeks ?? "").trim();

      if (!rumusCapaian || !rumusIndeks) {
        return NextResponse.json(
          {
            ok: false,
            message: "Rumus Capaian dan Rumus Indeks wajib diisi.",
          },
          { status: 400 }
        );
      }

      try {
        hitungRumusIndeks(rumusIndeks, {
          capaian: 0.5,
          saldo: 10,
          tl_belum_tuntas: 3,
          tl_sudah_tuntas: 4,
        });
      } catch (error) {
        return NextResponse.json(
          {
            ok: false,
            message: "Rumus Indeks Capaian tidak valid.",
            error:
              error instanceof Error
                ? error.message
                : "Rumus tidak dapat dihitung.",
          },
          { status: 400 }
        );
      }

      await pool.query(
        `
        INSERT INTO public.pengaturan_rumus_capaian (
          id,
          rumus_capaian,
          rumus_indeks,
          versi,
          updated_at
        )
        VALUES (1, $1, $2, 1, CURRENT_TIMESTAMP)

        ON CONFLICT (id) DO UPDATE SET
          rumus_capaian = EXCLUDED.rumus_capaian,
          rumus_indeks = EXCLUDED.rumus_indeks,
          versi = public.pengaturan_rumus_capaian.versi + 1,
          updated_at = CURRENT_TIMESTAMP
        `,
        [rumusCapaian, rumusIndeks]
      );

      await pool.query(
        `
        UPDATE public.dashboard_capaian_periode
        SET
          indeks_capaian_mode = 'OTOMATIS',
          updated_at = CURRENT_TIMESTAMP
        WHERE tahun = $1
        `,
        [settingsYear]
      );

      return NextResponse.json({
        ok: true,
        year: settingsYear,
        message:
          "Rumus berhasil disimpan. Mode indeks periode terpilih diaktifkan ke otomatis.",
      });
    }

    // =====================================================
    // 2. SIMPAN CAPAIAN MANUAL PER TAHUN
    // =====================================================

    if (body.capaian_manual !== undefined) {
      const capaian = Number(body.capaian_manual);

      if (!Number.isFinite(capaian) || capaian < 0 || capaian > 100) {
        return NextResponse.json(
          {
            ok: false,
            message: "Capaian manual harus antara 0–100%.",
          },
          { status: 400 }
        );
      }

      await pool.query(
        `
        INSERT INTO public.dashboard_capaian_periode (
          tahun,
          capaian_manual,
          indeks_capaian_manual,
          indeks_capaian_mode,
          updated_at
        )
        VALUES (
          $1,
          $2,
          0,
          'OTOMATIS',
          CURRENT_TIMESTAMP
        )

        ON CONFLICT (tahun) DO UPDATE SET
          capaian_manual = EXCLUDED.capaian_manual,
          updated_at = CURRENT_TIMESTAMP
        `,
        [settingsYear, capaian]
      );
    }

    // =====================================================
    // 3. SIMPAN MODE DAN NILAI INDEKS PER TAHUN
    // =====================================================

    const mode = body.indeks_capaian_mode as ModeIndeks | undefined;

    if (mode !== undefined) {
      if (mode !== "MANUAL" && mode !== "OTOMATIS") {
        return NextResponse.json(
          {
            ok: false,
            message: "Mode indeks harus MANUAL atau OTOMATIS.",
          },
          { status: 400 }
        );
      }

      let nilaiManual: number | null = null;

      if (body.indeks_capaian_manual !== undefined) {
        const kandidatManual = Number(body.indeks_capaian_manual);

        if (
          !Number.isFinite(kandidatManual) ||
          kandidatManual < 0 ||
          kandidatManual > 120
        ) {
          return NextResponse.json(
            {
              ok: false,
              message: "Indeks Capaian manual harus antara 0–120%.",
            },
            { status: 400 }
          );
        }

        nilaiManual = kandidatManual;
      }

      await pool.query(
        `
        INSERT INTO public.dashboard_capaian_periode (
          tahun,
          capaian_manual,
          indeks_capaian_manual,
          indeks_capaian_mode,
          updated_at
        )
        VALUES (
          $1,
          0,
          COALESCE($3, 0),
          $2,
          CURRENT_TIMESTAMP
        )

        ON CONFLICT (tahun) DO UPDATE SET
          indeks_capaian_manual = COALESCE(
            $3,
            public.dashboard_capaian_periode.indeks_capaian_manual
          ),
          indeks_capaian_mode = EXCLUDED.indeks_capaian_mode,
          updated_at = CURRENT_TIMESTAMP
        `,
        [settingsYear, mode, nilaiManual]
      );
    }

    // =====================================================
    // 4. KEMBALIKAN PENGATURAN TAHUN TERPILIH
    // =====================================================

    const result = await pool.query(
      `
      SELECT
        tahun,
        capaian_manual,
        indeks_capaian_manual,
        indeks_capaian_mode,
        updated_at
      FROM public.dashboard_capaian_periode
      WHERE tahun = $1
      LIMIT 1
      `,
      [settingsYear]
    );

    return NextResponse.json({
      ok: true,
      year: settingsYear,
      data: result.rows[0],
      message: "Pengaturan capaian berhasil disimpan.",
    });
  } catch (error) {
    console.error("PUT /api/dashboard/capaian ERROR:", error);

    return NextResponse.json(
      {
        ok: false,
        message: "Gagal menyimpan pengaturan capaian.",
        error: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 }
    );
  }
}
