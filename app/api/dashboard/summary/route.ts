import { NextResponse } from "next/server";
import { pool } from "@/lib/db";

const WEIGHTS = {
  BELUM_TL: 0,
  TL_BELUM_TUNTAS: 0.7,
  TL_SUDAH_TUNTAS: 1,
};

export async function GET(request: Request) {
  try {
    await pool.query("SELECT 1");

    // Ambil tahun yang dipilih dari query parameter.
    const { searchParams } = new URL(request.url);
    const yearParam = searchParams.get("year");

    const year =
      yearParam === null ? new Date().getFullYear() : Number(yearParam);

    if (!Number.isInteger(year) || year < 1900 || year > 9998) {
      return NextResponse.json(
        {
          ok: false,
          message: "Tahun periode tidak valid.",
        },
        { status: 400 }
      );
    }

    /*
     * FILTER PERIODE
     *
     * Data dihitung berdasarkan tahun LHA/LHP.
     * Contoh:
     * year=2026 hanya mengambil LHA/LHP
     * tanggal 1 Januari sampai sebelum 1 Januari 2027.
     *
     * $1 = tahun yang dipilih.
     */

    /*
     * =========================================================
     * SUMMARY SELURUH DATA PADA PERIODE TERPILIH
     * =========================================================
     *
     * 1 baris pada recommendations = 1 rekomendasi.
     *
     * Capaian =
     * ((Sudah TL × 70%) + (Sudah Tuntas × 100%))
     * / Total rekomendasi
     */

    const result = await pool.query(
      `
  WITH selected_recommendations AS (
    SELECT
      r.id,
      r.source,
      r.category,
      r.lha_number,
      r.recommendation_number,
      r.tahun_periode,

      COALESCE(h.follow_up_status, r.follow_up_status)
        AS follow_up_status,

      COALESCE(h.saldo_status, r.saldo_status)
        AS saldo_status

    FROM public.recommendations r

    LEFT JOIN LATERAL (
      SELECT
        qh.id,
        qh.follow_up_status,
        qh.saldo_status
      FROM public.recommendation_quarter_history qh
      WHERE qh.recommendation_id = r.id
        AND qh.tahun_periode = $1
        AND qh.is_active = TRUE
      ORDER BY qh.triwulan DESC, qh.id DESC
      LIMIT 1
    ) h ON TRUE

    WHERE r.asal_recommendation_id IS NULL
   
    AND (
      r.tahun_periode = $1
      OR h.id IS NOT NULL
    )
  )

  SELECT
    COUNT(*)::int AS total,

    COUNT(*) FILTER (
      WHERE follow_up_status = 'BELUM_TL'
    )::int AS belum_tl,

    COUNT(*) FILTER (
      WHERE follow_up_status = 'SUDAH_TL'
    )::int AS tl_belum_tuntas,

    COUNT(*) FILTER (
      WHERE follow_up_status = 'SUDAH_TUNTAS'
    )::int AS tl_sudah_tuntas,

    COUNT(*) FILTER (
      WHERE saldo_status = 'MASUK_SALDO'
    )::int AS masuk_saldo,

    COUNT(*) FILTER (
      WHERE saldo_status = 'BELUM_SALDO'
    )::int AS belum_saldo

  FROM selected_recommendations
  `,
      [year]
    );

    /*
     * =========================================================
     * SUMMARY BPK PADA PERIODE TERPILIH
     * =========================================================
     */

    const bpkResult = await pool.query(
      `
  WITH selected_recommendations AS (
    SELECT
      r.id,
      r.source,
      r.category,
      r.lha_number,
      r.recommendation_number,
      r.tahun_periode,
      COALESCE(h.follow_up_status, r.follow_up_status)
        AS follow_up_status,
      COALESCE(h.saldo_status, r.saldo_status)
        AS saldo_status
    FROM public.recommendations r
    LEFT JOIN LATERAL (
      SELECT
        qh.id,
        qh.follow_up_status,
        qh.saldo_status
      FROM public.recommendation_quarter_history qh
      WHERE qh.recommendation_id = r.id
        AND qh.tahun_periode = $1
        AND qh.is_active = TRUE
      ORDER BY qh.triwulan DESC, qh.id DESC
      LIMIT 1
    ) h ON TRUE
    WHERE r.asal_recommendation_id IS NULL
   
    AND (
      r.tahun_periode = $1
      OR h.id IS NOT NULL
    )
  ),
  bpk_unique AS (
    SELECT DISTINCT ON (
      source,
      category,
      COALESCE(NULLIF(TRIM(lha_number), ''), 'ID-' || id::text),
      COALESCE(recommendation_number::text, 'ID-' || id::text),
      tahun_periode
    )
      id,
      source,
      category,
      saldo_status,
      follow_up_status,
      lha_number,
      recommendation_number,
      tahun_periode
    FROM selected_recommendations
    WHERE UPPER(TRIM(source)) = 'BPK'
    ORDER BY
      source,
      category,
      COALESCE(NULLIF(TRIM(lha_number), ''), 'ID-' || id::text),
      COALESCE(recommendation_number::text, 'ID-' || id::text),
      tahun_periode,
      id DESC
  )
  SELECT
    COUNT(*)::int AS total,

    COUNT(*) FILTER (
      WHERE saldo_status = 'MASUK_SALDO'
    )::int AS masuk_saldo,

    COUNT(*) FILTER (
      WHERE saldo_status = 'BELUM_SALDO'
    )::int AS belum_saldo,

    COUNT(*) FILTER (
      WHERE UPPER(TRIM(category)) IN (
        'KEUANGAN',
        'LAPORAN KEUANGAN'
      )
    )::int AS keuangan,

    COUNT(*) FILTER (
      WHERE UPPER(TRIM(category)) IN (
        'BUKAN_KEUANGAN',
        'BUKAN KEUANGAN'
      )
    )::int AS bukan_keuangan,

    COUNT(*) FILTER (
      WHERE follow_up_status = 'BELUM_TL'
    )::int AS belum_tl,

    COUNT(*) FILTER (
      WHERE follow_up_status IN ('SUDAH_TL', 'BELUM_TUNTAS')
    )::int AS tl_belum_tuntas,

    COUNT(*) FILTER (
      WHERE follow_up_status = 'SUDAH_TUNTAS'
    )::int AS tl_sudah_tuntas,
    
    COUNT(*) FILTER (
      WHERE saldo_status = 'MASUK_SALDO'
        AND follow_up_status IN ('SUDAH_TL', 'BELUM_TUNTAS')
    )::int AS masuk_tl_belum_tuntas,
    
    COUNT(*) FILTER (
      WHERE saldo_status = 'MASUK_SALDO'
        AND follow_up_status = 'SUDAH_TUNTAS'
    )::int AS masuk_tl_sudah_tuntas,
    
    COUNT(*) FILTER (
      WHERE saldo_status = 'BELUM_SALDO'
        AND follow_up_status IN ('SUDAH_TL', 'BELUM_TUNTAS')
    )::int AS belum_saldo_tl_belum_tuntas,
    
    COUNT(*) FILTER (
      WHERE saldo_status = 'BELUM_SALDO'
        AND follow_up_status = 'SUDAH_TUNTAS'
    )::int AS belum_saldo_tl_sudah_tuntas

  FROM bpk_unique
  `,
      [year]
    );

    /*
     * =========================================================
     * SUMMARY ITJEN PADA PERIODE TERPILIH
     * =========================================================
     */

    const itjenResult = await pool.query(
      `
      WITH selected_recommendations AS (
        SELECT
          r.id,
          r.source,
          r.category,
          r.lha_number,
          r.recommendation_number,
          r.tahun_periode,
    
          COALESCE(h.follow_up_status, r.follow_up_status)
            AS follow_up_status,
    
          COALESCE(h.saldo_status, r.saldo_status)
            AS saldo_status
    
        FROM public.recommendations r
    
        LEFT JOIN LATERAL (
          SELECT
            qh.id,
            qh.follow_up_status,
            qh.saldo_status
          FROM public.recommendation_quarter_history qh
          WHERE qh.recommendation_id = r.id
            AND qh.tahun_periode = $1
            AND qh.is_active = TRUE
          ORDER BY qh.triwulan DESC, qh.id DESC
          LIMIT 1
        ) h ON TRUE
    
        WHERE r.asal_recommendation_id IS NULL
          AND (
            r.tahun_periode = $1
            OR h.id IS NOT NULL
          )
      ),
    
      itjen_unique AS (
        SELECT DISTINCT ON (
          UPPER(TRIM(source)),
          COALESCE(
            NULLIF(UPPER(TRIM(lha_number)), ''),
            'ID-LHA-' || id::text
          ),
          COALESCE(
            NULLIF(TRIM(recommendation_number::text), ''),
            'ID-REC-' || id::text
          ),
          tahun_periode
        )
          id,
          category,
          saldo_status,
          follow_up_status,
          tahun_periode
    
        FROM selected_recommendations
    
        WHERE UPPER(TRIM(source)) = 'ITJEN'
    
        ORDER BY
          UPPER(TRIM(source)),
          COALESCE(
            NULLIF(UPPER(TRIM(lha_number)), ''),
            'ID-LHA-' || id::text
          ),
          COALESCE(
            NULLIF(TRIM(recommendation_number::text), ''),
            'ID-REC-' || id::text
          ),
          tahun_periode,
          id DESC
      )
    
      SELECT
        COUNT(*)::int AS total,
    
        COUNT(*) FILTER (
          WHERE follow_up_status = 'BELUM_TL'
        )::int AS belum_tl,
        SELECT
  COUNT(*)::int AS total,

  COUNT(*) FILTER (
    WHERE saldo_status = 'MASUK_SALDO'
  )::int AS masuk_saldo,

  COUNT(*) FILTER (
    WHERE saldo_status = 'BELUM_SALDO'
  )::int AS belum_saldo,

  COUNT(*) FILTER (
    WHERE follow_up_status = 'BELUM_TL'
  )::int AS belum_tl,
    
        COUNT(*) FILTER (
          WHERE follow_up_status IN ('SUDAH_TL', 'BELUM_TUNTAS')
        )::int AS tl_belum_tuntas,
        
        COUNT(*) FILTER (
          WHERE follow_up_status = 'SUDAH_TUNTAS'
        )::int AS tl_sudah_tuntas,
        
        COUNT(*) FILTER (
          WHERE saldo_status = 'MASUK_SALDO'
            AND follow_up_status IN ('SUDAH_TL', 'BELUM_TUNTAS')
        )::int AS masuk_tl_belum_tuntas,
        
        COUNT(*) FILTER (
          WHERE saldo_status = 'MASUK_SALDO'
            AND follow_up_status = 'SUDAH_TUNTAS'
        )::int AS masuk_tl_sudah_tuntas,
        
        COUNT(*) FILTER (
          WHERE saldo_status = 'BELUM_SALDO'
            AND follow_up_status IN ('SUDAH_TL', 'BELUM_TUNTAS')
        )::int AS belum_saldo_tl_belum_tuntas,
        
        COUNT(*) FILTER (
          WHERE saldo_status = 'BELUM_SALDO'
            AND follow_up_status = 'SUDAH_TUNTAS'
        )::int AS belum_saldo_tl_sudah_tuntas,
        COUNT(*) FILTER (
          WHERE UPPER(TRIM(category)) IN (
            'KEUANGAN',
            'LAPORAN KEUANGAN',
            'LAPORAN_KEUANGAN'
          )
        )::int AS laporan_keuangan,
    
        COUNT(*) FILTER (
          WHERE UPPER(TRIM(category)) IN (
            'BUKAN_KEUANGAN',
            'BUKAN KEUANGAN'
          )
        )::int AS bukan_keuangan,
    
        COUNT(*) FILTER (
          WHERE UPPER(TRIM(category)) IN (
            'TINDAK_PEMERIKSAAN',
            'TINDAK PEMERIKSAAN',
            'TINDAK_LANJUT_PEMERIKSAAN',
            'TINDAK LANJUT PEMERIKSAAN'
          )
        )::int AS tindak_pemeriksaan
    
      FROM itjen_unique
      `,
      [year]
    );

    const row = result.rows[0];
    const bpk = bpkResult.rows[0];
    const itjen = itjenResult.rows[0];
    const hitungPersentaseCapaian = (
      totalRekomendasi: number,
      tlBelumTuntas: number,
      tlSudahTuntas: number
    ): number => {
      if (totalRekomendasi <= 0) return 0;

      return (
        ((tlBelumTuntas * WEIGHTS.TL_BELUM_TUNTAS +
          tlSudahTuntas * WEIGHTS.TL_SUDAH_TUNTAS) /
          totalRekomendasi) *
        100
      );
    };

    const total = Number(row.total) || 0;

    const belumTl = Number(row.belum_tl) || 0;
    const tlBelumTuntas = Number(row.tl_belum_tuntas) || 0;
    const tlSudahTuntas = Number(row.tl_sudah_tuntas) || 0;

    const masukSaldo = Number(row.masuk_saldo) || 0;
    const belumSaldo = Number(row.belum_saldo) || 0;

    /*
     * =========================================================
     * RUMUS CAPAIAN
     * =========================================================
     */

    const capaian =
      total > 0
        ? (tlBelumTuntas * WEIGHTS.TL_BELUM_TUNTAS +
            tlSudahTuntas * WEIGHTS.TL_SUDAH_TUNTAS) /
          total
        : 0;

    /*
     * =========================================================
     * PERSENTASE SALDO
     * =========================================================
     */

    const persentaseSaldo = total > 0 ? (masukSaldo / total) * 100 : 0;

    const persentaseBelumSaldo = total > 0 ? (belumSaldo / total) * 100 : 0;

    /*
     * =========================================================
     * PERHITUNGAN BPK
     * =========================================================
     */

    const bpkTotal = Number(bpk.total) || 0;
    const bpkMasukSaldo = Number(bpk.masuk_saldo) || 0;

    const bpkPersentaseSaldo =
      bpkTotal > 0 ? (bpkMasukSaldo / bpkTotal) * 100 : 0;
    // CAPAIAN BPK MASUK SALDO
    const bpkCapaianMasukSaldo = hitungPersentaseCapaian(
      bpkMasukSaldo,
      Number(bpk.masuk_tl_belum_tuntas) || 0,
      Number(bpk.masuk_tl_sudah_tuntas) || 0
    );

    // CAPAIAN BPK BELUM MASUK SALDO
    const bpkCapaianBelumSaldo = hitungPersentaseCapaian(
      Number(bpk.belum_saldo) || 0,
      Number(bpk.belum_saldo_tl_belum_tuntas) || 0,
      Number(bpk.belum_saldo_tl_sudah_tuntas) || 0
    );

    // CAPAIAN BPK KESELURUHAN
    const bpkCapaianKeseluruhan = hitungPersentaseCapaian(
      bpkTotal,
      Number(bpk.tl_belum_tuntas) || 0,
      Number(bpk.tl_sudah_tuntas) || 0
    );

    const itjenTotal = Number(itjen.total) || 0;
    const itjenMasukSaldo = Number(itjen.masuk_saldo) || 0;
    const itjenBelumSaldo = Number(itjen.belum_saldo) || 0;

    // CAPAIAN ITJEN MASUK SALDO
    const itjenCapaianMasukSaldo = hitungPersentaseCapaian(
      itjenMasukSaldo,
      Number(itjen.masuk_tl_belum_tuntas) || 0,
      Number(itjen.masuk_tl_sudah_tuntas) || 0
    );

    // CAPAIAN ITJEN BELUM MASUK SALDO
    const itjenCapaianBelumSaldo = hitungPersentaseCapaian(
      itjenBelumSaldo,
      Number(itjen.belum_saldo_tl_belum_tuntas) || 0,
      Number(itjen.belum_saldo_tl_sudah_tuntas) || 0
    );

    // CAPAIAN ITJEN KESELURUHAN
    const itjenCapaianKeseluruhan = hitungPersentaseCapaian(
      itjenTotal,
      Number(itjen.tl_belum_tuntas) || 0,
      Number(itjen.tl_sudah_tuntas) || 0
    );

    /*
     * =========================================================
     * RESPONSE
     * =========================================================
     */

    return NextResponse.json({
      ok: true,
      year,

      data: {
        total,

        belumTl,

        // Sudah TL berarti TL Belum Tuntas.
        sudahTl: tlBelumTuntas,

        sudahTuntas: tlSudahTuntas,

        masukSaldo,
        belumSaldo,

        persentaseSaldo: Number(persentaseSaldo.toFixed(2)),

        persentaseBelumSaldo: Number(persentaseBelumSaldo.toFixed(2)),

        capaian: Number(capaian.toFixed(2)),

        capaianWeights: {
          BELUM_TL: 0,
          SUDAH_TL: 70,
          SUDAH_TUNTAS: 100,
        },

        bpk: {
          total: bpkTotal,

          belumTl: Number(bpk.belum_tl) || 0,

          sudahTl: Number(bpk.tl_belum_tuntas) || 0,

          sudahTuntas: Number(bpk.tl_sudah_tuntas) || 0,

          masukSaldo: bpkMasukSaldo,

          belumSaldo: Number(bpk.belum_saldo) || 0,

          keuangan: Number(bpk.keuangan) || 0,

          bukanKeuangan: Number(bpk.bukan_keuangan) || 0,

          persentaseSaldo: Number(bpkPersentaseSaldo.toFixed(2)),

          persentaseCapaianMasukSaldo: Number(bpkCapaianMasukSaldo.toFixed(2)),

          persentaseCapaianBelumSaldo: Number(bpkCapaianBelumSaldo.toFixed(2)),

          persentaseCapaianKeseluruhan: Number(
            bpkCapaianKeseluruhan.toFixed(2)
          ),
        },

        itjen: {
          total: Number(itjen.total) || 0,

          belumTl: Number(itjen.belum_tl) || 0,
          sudahTl: Number(itjen.tl_belum_tuntas) || 0,
          sudahTuntas: Number(itjen.tl_sudah_tuntas) || 0,

          masukSaldo: Number(itjen.masuk_saldo) || 0,
          belumSaldo: Number(itjen.belum_saldo) || 0,

          persentaseSaldo:
            itjenTotal > 0
              ? Number(((itjenMasukSaldo / itjenTotal) * 100).toFixed(2))
              : 0,

          persentaseCapaianMasukSaldo: Number(
            itjenCapaianMasukSaldo.toFixed(2)
          ),

          persentaseCapaianBelumSaldo: Number(
            itjenCapaianBelumSaldo.toFixed(2)
          ),

          persentaseCapaianKeseluruhan: Number(
            itjenCapaianKeseluruhan.toFixed(2)
          ),
          laporanKeuangan: Number(itjen.laporan_keuangan) || 0,
          bukanKeuangan: Number(itjen.bukan_keuangan) || 0,
          tindakPemeriksaan: Number(itjen.tindak_pemeriksaan) || 0,
        },
      },
    });
  } catch (error) {
    console.error("========== DASHBOARD SUMMARY ERROR ==========");
    console.error(error);
    console.error("=============================================");

    return NextResponse.json(
      {
        ok: false,
        message:
          error instanceof Error
            ? error.message
            : "Gagal mengambil summary dashboard",
      },
      {
        status: 500,
      }
    );
  }
}
