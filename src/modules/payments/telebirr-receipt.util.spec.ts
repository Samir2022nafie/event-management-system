import {
  extractTelebirrReceiptId,
  parseTelebirrReceiptHtml,
  matchesTelebirrPhone,
} from './telebirr-receipt.util';

describe('telebirr-receipt.util', () => {
  it('extracts receipt IDs from Telebirr SMS, URL, or raw ID', () => {
    expect(
      extractTelebirrReceiptId(
        'You have transferred ETB 10.00 to Samir Nafie on 27/12/2026. Your transaction number is CKE89AB12X. Link: https://transactioninfo.ethiotelecom.et/receipt/CKE89AB12X',
      ),
    ).toBe('CKE89AB12X');

    expect(
      extractTelebirrReceiptId('https://transactioninfo.ethiotelecom.et/receipt/DET7766XYZ'),
    ).toBe('DET7766XYZ');

    expect(
      extractTelebirrReceiptId('transactioninfo.ethiotelecom.et/receipt/DL89XY12AB'),
    ).toBe('DL89XY12AB');

    expect(
      extractTelebirrReceiptId('Your transaction number is: DL89XY12AB. Thank you!'),
    ).toBe('DL89XY12AB');

    expect(extractTelebirrReceiptId('ABC1XYZ234')).toBe('ABC1XYZ234');
    expect(extractTelebirrReceiptId('https://evil.example.com/fake')).toBeNull();
  });

  it('parses Ethio Telecom horizontal multi-column transaction table without confusing headers for receiptNo', () => {
    const ethioTelecomHorizontalHtml = `
      <html>
        <body>
          <table>
            <tr><td>የከፋይ ስም/Payer Name</td><td>Samir Nafie</td></tr>
            <tr><td>የገንዘብ ተቀባይ ስም/Credited Party name</td><td>jodo</td></tr>
            <tr><td>የገንዘብ ተቀባይ ቴሌብር ቁ./Credited party account no</td><td>2519****8008</td></tr>
            <tr><td>የክፍያው ሁኔታ/transaction status</td><td>Completed</td></tr>
          </table>
          <table>
            <tr>
              <th>የክፍያ ቁጥር/Receipt No.</th>
              <th>የክፍያ ቀን/Payment date</th>
              <th>የተከፈለው መጠን/Settled Amount</th>
            </tr>
            <tr>
              <td>DL89XY12AB</td>
              <td>28-12-2026 14:30:05</td>
              <td>1.00 Birr</td>
            </tr>
          </table>
        </body>
      </html>
    `;

    const parsed = parseTelebirrReceiptHtml(ethioTelecomHorizontalHtml, 'DL89XY12AB');
    expect(parsed).not.toBeNull();
    expect(parsed?.receiptNo).toBe('DL89XY12AB');
    expect(parsed?.paymentDate).toBe('28-12-2026 14:30:05');
    expect(parsed?.settledAmount).toBe(1);
    expect(parsed?.creditedAccountNo).toBe('2519****8008');
    expect(parsed?.status).toBe('Completed');
  });

  it('parses bilingual Ethio Telecom receipt HTML rows', () => {
    const sampleHtml = `
      <html>
        <body>
          <table>
            <tr><td>የከፋይ ስም/Payer Name</td><td>Abebe Bikila</td></tr>
            <tr><td>የገንዘብ ተቀባይ ስም/Credited Party name</td><td>Samir Nafie</td></tr>
            <tr><td>የገንዘብ ተቀባይ ቴሌብር ቁ./Credited party account no</td><td>2519****5678</td></tr>
            <tr><td>የክፍያው ሁኔታ/transaction status</td><td>Completed</td></tr>
            <tr><td>የክፍያ ቁጥር/Receipt No.</td><td>CKE89AB12X</td></tr>
            <tr><td>የተከፈለው መጠን/Settled Amount</td><td>15.00 Birr</td></tr>
          </table>
        </body>
      </html>
    `;

    const parsed = parseTelebirrReceiptHtml(sampleHtml, 'CKE89AB12X');
    expect(parsed).not.toBeNull();
    expect(parsed?.status).toBe('Completed');
    expect(parsed?.settledAmount).toBe(15);
    expect(parsed?.creditedAccountNo).toBe('2519****5678');
    expect(parsed?.creditedPartyName).toBe('Samir Nafie');
    expect(parsed?.receiptNo).toBe('CKE89AB12X');
  });

  it('matches masked and unmasked Telebirr phone numbers accurately', () => {
    expect(matchesTelebirrPhone('2519****5678', '+251911225678')).toBe(true);
    expect(matchesTelebirrPhone('2519****5678', '0911225678')).toBe(true);
    expect(matchesTelebirrPhone('09****5678', '+251911225678')).toBe(true);
    expect(matchesTelebirrPhone('251911225678', '0911225678')).toBe(true);

    expect(matchesTelebirrPhone('2519****5678', '0911229999')).toBe(false);
    expect(matchesTelebirrPhone('2517****5678', '0911225678')).toBe(false);
  });
});
