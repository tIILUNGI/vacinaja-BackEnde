/**
 * Validacao do Bilhete de Identidade (BI) angolano.
 *
 * Formato oficial (Lei n.º 4/09 e Lei n.º 3/21):
 *   14 caracteres = 9 digitos sequenciais + 2 letras MAIUSCULAS da provincia + 3 digitos
 *   Exemplo: 006151112LA041
 *
 * O NIF de pessoa singular em Angola e igual ao numero do BI.
 * Regras estritas: letras minusculas, espacos, hifens, acentos ou quaisquer
 * caracteres "estranhos" sao rejeitados como "numero do bilhete incorrecto".
 */

// Siglas provinciais de 2 letras usadas nos BI/NIF de pessoa singular.
// A validacao do formato nao depende desta tabela (para nao rejeitar BIs reais
// com siglas menos comuns); a tabela serve para identificar a provincia.
export const PROVINCIAS_BI: Record<string, string> = {
  BO: 'Bengo',
  BE: 'Benguela',
  BG: 'Benguela',
  BI: 'Bie',
  CB: 'Cabinda',
  CC: 'Cuando Cubango',
  CN: 'Cuanza Norte',
  CS: 'Cuanza Sul',
  CU: 'Cunene',
  HA: 'Huambo',
  HL: 'Huila',
  LA: 'Luanda',
  LN: 'Lunda Norte',
  LS: 'Lunda Sul',
  MA: 'Malanje',
  MO: 'Moxico',
  NA: 'Namibe',
  UI: 'Uige',
  ZA: 'Zaire',
};

export interface BIValidationResult {
  ok: boolean;
  value?: string;
  provincia?: string;
  error?: string;
}

export function normalizeBI(raw: unknown): string {
  return String(raw ?? '').trim();
}

export function validateAngolanBI(raw: unknown): BIValidationResult {
  const value = normalizeBI(raw);

  if (!value) {
    return { ok: false, error: 'Numero do bilhete de identidade e obrigatorio.' };
  }

  if (value.length !== 14) {
    return {
      ok: false,
      error: 'Numero do bilhete incorrecto: deve ter exactamente 14 caracteres (ex.: 006151112LA041).',
    };
  }

  if (!/^\d{9}[A-Z]{2}\d{3}$/.test(value)) {
    if (/[a-z]/.test(value)) {
      return {
        ok: false,
        error: 'Numero do bilhete incorrecto: as letras da provincia devem ser MAIUSCULAS (ex.: 006151112LA041).',
      };
    }
    return {
      ok: false,
      error: 'Numero do bilhete incorrecto. Formato oficial: 9 digitos + 2 letras maiusculas da provincia + 3 digitos (ex.: 006151112LA041).',
    };
  }

  const provincia = PROVINCIAS_BI[value.slice(9, 11)];
  return { ok: true, value, provincia };
}
