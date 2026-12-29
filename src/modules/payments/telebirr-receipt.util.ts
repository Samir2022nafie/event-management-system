/**
 * Utilities for parsing and verifying official Ethio Telecom Telebirr receipts
 * fetched directly from https://transactioninfo.ethiotelecom.et/receipt/{id}
 */

export interface ParsedTelebirrReceipt {
  receiptNo: string;
  status: string;
  settledAmount: number | null;
  creditedAccountNo?: string;
  creditedPartyName?: string;
  payerName?: string;
  payerAccountNo?: string;
  paymentDate?: string;
  rawPairs: Record<string, string>;
}

const TELEBIRR_RECEIPT_BASE = 'https://transactioninfo.ethiotelecom.et/receipt/';

export function extractTelebirrReceiptId(input: string): string | null {
  const trimmed = (input || '').trim();
  if (!trimmed) return null;

  // 1. Official Ethio Telecom receipt URL inside SMS or pasted link
  const urlMatch = trimmed.match(
    /(?:https?:\/\/)?transactioninfo\.ethiotelecom\.et\/receipt\/([A-Za-z0-9_-]{6,40})/i,
  );
  if (urlMatch?.[1]) {
    return urlMatch[1].trim();
  }

  // 2. Common SMS wording: "transaction number is CKE89...", "transaction number is: CKE89...", or "Ref No: ..."
  const smsRefMatch = trimmed.match(
    /(?:transaction\s*(?:number|no\.?|id)|receipt\s*(?:number|no\.?)|ref(?:erence)?\s*(?:number|no\.?|id)?|የክፍያ\s*ቁጥር(?:ዎ)?)(?:\s+(?:\bis\b)?\s*[:#\-]?\s*|\s*[:#\-]\s*)([A-Za-z0-9_-]{6,32})/i,
  );
  if (smsRefMatch?.[1]) {
    return smsRefMatch[1].trim();
  }

  // 3. Direct alphanumeric receipt ID
  if (/^[A-Za-z0-9_-]{6,40}$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

export function buildTelebirrReceiptUrl(receiptId: string): string {
  return `${TELEBIRR_RECEIPT_BASE}${encodeURIComponent(receiptId)}`;
}

const KNOWN_HEADER_PATTERNS: RegExp[] = [
  /receipt\s*no/i,
  /የክፍያ\s*ቁጥር/i,
  /payment\s*date/i,
  /የክፍያ\s*ቀን/i,
  /settled\s*amount/i,
  /የተከፈለው\s*መጠን/i,
  /total\s*paid/i,
  /ጠቅላላ/i,
  /service\s*fee/i,
  /discount\s*amount/i,
  /transaction\s*status/i,
  /የክፍያው\s*ሁኔታ/i,
  /payer\s*(?:name|telebirr)/i,
  /የከፋይ/i,
  /credited\s*party/i,
  /የገንዘብ\s*ተቀባይ/i,
];

function isKnownReceiptHeader(cellText: string): boolean {
  return KNOWN_HEADER_PATTERNS.some((pattern) => pattern.test(cellText));
}

export function isValidTelebirrReceiptCode(value: string | undefined | null): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  return (
    /^[A-Za-z0-9_-]{6,32}$/.test(trimmed) &&
    /\d/.test(trimmed) &&
    !isKnownReceiptHeader(trimmed)
  );
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function stripTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseTelebirrReceiptHtml(
  html: string,
  fallbackReceiptId: string,
): ParsedTelebirrReceipt | null {
  if (!html || !/<html|<table|<tr/i.test(html)) {
    return null;
  }

  const rawPairs: Record<string, string> = {};
  const rows: string[][] = [];
  const rowRegex = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRegex.exec(html)) !== null) {
    const rowHtml = rowMatch[1];
    const cellRegex = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
    const cells: string[] = [];
    let cellMatch: RegExpExecArray | null;

    while ((cellMatch = cellRegex.exec(rowHtml)) !== null) {
      const cleaned = stripTags(cellMatch[1]);
      if (cleaned) cells.push(cleaned);
    }

    if (cells.length > 0) {
      rows.push(cells);
    }
  }

  for (let r = 0; r < rows.length; r++) {
    const cells = rows[r];
    if (cells.length === 2) {
      if (!isKnownReceiptHeader(cells[1])) {
        rawPairs[cells[0].toLowerCase()] = cells[1];
      }
      continue;
    }

    if (cells.length >= 3) {
      const headerCellCount = cells.filter(isKnownReceiptHeader).length;

      // Ethio Telecom "Transaction details" table puts 3+ column headers in one <tr>
      // (Receipt No. | Payment date | Settled Amount) and the values in the next <tr>.
      if (headerCellCount >= 2 && r + 1 < rows.length) {
        const nextRow = rows[r + 1];
        const colCount = Math.min(cells.length, nextRow.length);
        for (let col = 0; col < colCount; col++) {
          if (isKnownReceiptHeader(cells[col]) && nextRow[col] && !isKnownReceiptHeader(nextRow[col])) {
            rawPairs[cells[col].toLowerCase()] = nextRow[col];
          }
        }
        continue;
      }

      // Even-column side-by-side label/value pairs (e.g. 4 cells: label1 | val1 | label2 | val2)
      if (headerCellCount <= 1 && cells.length % 2 === 0) {
        for (let i = 0; i + 1 < cells.length; i += 2) {
          if (!isKnownReceiptHeader(cells[i + 1])) {
            rawPairs[cells[i].toLowerCase()] = cells[i + 1];
          }
        }
      }
    }
  }

  const findField = (patterns: RegExp[]): string | undefined => {
    for (const [key, val] of Object.entries(rawPairs)) {
      if (patterns.some((p) => p.test(key)) && val) {
        return val;
      }
    }
    return undefined;
  };

  // Fallback inline plain-text matching
  const plainText = stripTags(html);
  const inlineField = (regex: RegExp): string | undefined => {
    const m = plainText.match(regex);
    return m?.[1]?.trim();
  };

  const receiptCandidate =
    findField([/receipt\s*no/i, /የክፍያ\s*ቁጥር/i]) ||
    inlineField(/(?:Receipt\s*No\.?|የክፍያ\s*ቁጥር)\s*:?\s*([A-Za-z0-9_-]{6,32})/i);
  const receiptNo = isValidTelebirrReceiptCode(receiptCandidate)
    ? receiptCandidate.trim()
    : fallbackReceiptId.trim();

  const status =
    findField([/transaction\s*status/i, /የክፍያው\s*ሁኔታ/i]) ||
    inlineField(/(?:transaction\s*status|የክፍያው\s*ሁኔታ)\s*:?\s*([A-Za-z]+)/i) ||
    '';

  const amountRaw =
    findField([/settled\s*amount/i, /የተከፈለው\s*መጠን/i, /total\s*paid/i]) ||
    inlineField(/(?:Settled\s*Amount|የተከፈለው\s*መጠን)\s*:?\s*([0-9,.]+\s*Birr?)/i);

  let settledAmount: number | null = null;
  if (amountRaw) {
    const numMatch = amountRaw.replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
    if (numMatch?.[1]) {
      const parsed = Number(numMatch[1]);
      if (!Number.isNaN(parsed)) {
        settledAmount = parsed;
      }
    }
  }

  const creditedAccountNo =
    findField([/credited\s*party\s*account/i, /የገንዘብ\s*ተቀባይ\s*ቴሌብር/i]) ||
    inlineField(/(?:Credited\s*party\s*account\s*no\.?|የገንዘብ\s*ተቀባይ\s*ቴሌብር\s*ቁ\.?)\s*:?\s*([0-9*+]+)/i);

  const creditedPartyName =
    findField([/credited\s*party\s*name/i, /የገንዘብ\s*ተቀባይ\s*ስም/i]);

  const payerAccountNo =
    findField([/payer\s*telebirr/i, /የከፋይ\s*ቴሌብር/i]);

  const payerName =
    findField([/payer\s*name/i, /የከፋይ\s*ስም/i]);

  const paymentDate =
    findField([/payment\s*date/i, /የክፍያ\s*ቀን/i]);

  // Ensure it actually looks like a valid receipt page
  if (!status && settledAmount === null && !creditedAccountNo && !creditedPartyName) {
    return null;
  }

  return {
    receiptNo,
    status,
    settledAmount,
    creditedAccountNo,
    creditedPartyName,
    payerName,
    payerAccountNo,
    paymentDate,
    rawPairs,
  };
}

function toInternationalDigits(phone: string): string | null {
  const cleaned = phone.replace(/[^\d]/g, '');
  if (/^0[79]\d{8}$/.test(cleaned)) {
    return `251${cleaned.slice(1)}`;
  }
  if (/^251[79]\d{8}$/.test(cleaned)) {
    return cleaned;
  }
  if (/^[79]\d{8}$/.test(cleaned)) {
    return `251${cleaned}`;
  }
  return null;
}

/**
 * Matches an Ethio Telecom receipt's potentially masked phone (e.g. "2519****5678",
 * "251911****78", "09****5678", or full "251911225678") against the expected owner phone.
 */
export function matchesTelebirrPhone(
  receiptAccount: string | undefined,
  expectedPhone: string | undefined | null,
): boolean {
  if (!receiptAccount || !expectedPhone) return false;

  const expected251 = toInternationalDigits(expectedPhone);
  if (!expected251) return false;

  let normalizedMask = receiptAccount.replace(/\s+/g, '').replace(/^\+/, '');
  if (normalizedMask.startsWith('0')) {
    normalizedMask = `251${normalizedMask.slice(1)}`;
  } else if (/^[79]/.test(normalizedMask)) {
    normalizedMask = `251${normalizedMask}`;
  }
  normalizedMask = normalizedMask.replace(/[^0-9*]/g, '');
  if (!normalizedMask) return false;

  // Unmasked full comparison
  if (!normalizedMask.includes('*')) {
    return normalizedMask === expected251;
  }

  // Require at least 3 visible digits so overly generic masks cannot match anything
  const visibleDigitsCount = normalizedMask.replace(/\*/g, '').length;
  if (visibleDigitsCount < 3) return false;

  const regexStr =
    '^' +
    normalizedMask
      .split(/\*+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*') +
    '$';

  return new RegExp(regexStr).test(expected251);
}
