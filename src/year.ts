import { findSpreadsheetId, getDriveClient, getSheetsClient, listSheets, spreadsheetName } from "./sheets.js";

// Makes sure the spreadsheet for a year exists. A new one is a copy of the
// previous year's file with every tab except Template removed. It only gets its
// real name once that is verified, so no sync can ever find a file that still
// contains last year's months.
export async function ensureYearSpreadsheet(year: number): Promise<void> {
  const name = spreadsheetName(year);
  if (await findSpreadsheetId(name)) return;

  const byHand = `Create "${name}" by hand: copy last year's file, delete every tab except Template, and share it with the program's Google account as editor.`;
  const prevId = await findSpreadsheetId(spreadsheetName(year - 1));
  if (!prevId) throw new Error(`"${spreadsheetName(year - 1)}" not found, nothing to copy. ${byHand}`);

  const drive = await getDriveClient();
  const sheets = await getSheetsClient();
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID;

  let newId: string;
  try {
    const res = await drive.files.copy({
      fileId: prevId,
      requestBody: { name: `${name} (being created)`, ...(folderId ? { parents: [folderId] } : {}) },
    });
    newId = res.data.id!;
  } catch (err) {
    throw new Error(`Google refused to create the file (${err instanceof Error ? err.message : String(err)}). ${byHand}`);
  }

  try {
    const tabs = await listSheets(sheets, newId);
    const template = tabs.find(s => s.properties?.title === "Template")?.properties?.sheetId;
    if (template == null) throw new Error("the copied file has no Template tab");
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: newId,
      requestBody: {
        requests: [
          // A spreadsheet needs at least one visible tab.
          { updateSheetProperties: { properties: { sheetId: template, hidden: false }, fields: "hidden" } },
          ...tabs
            .filter(s => s.properties?.sheetId !== template)
            .map(s => ({ deleteSheet: { sheetId: s.properties!.sheetId! } })),
        ],
      },
    });
    const left = (await listSheets(sheets, newId)).map(s => s.properties?.title);
    if (left.length !== 1 || left[0] !== "Template") throw new Error(`unexpected tabs left: ${left.join(", ")}`);
    await drive.files.update({ fileId: newId, requestBody: { name } });
  } catch (err) {
    // Only ever the half-finished copy made above.
    await drive.files.update({ fileId: newId, requestBody: { trashed: true } }).catch(() => {});
    throw new Error(`Preparing the file failed (${err instanceof Error ? err.message : String(err)}). ${byHand}`);
  }
  console.log(`[year-create] Created ${name}`);
}
