import { randomInt } from 'node:crypto';
import type { Certificate, EnrollmentTargetType, Prisma } from '@prisma/client';
import { PDFDocument, rgb, StandardFonts, type PDFFont } from 'pdf-lib';
import type { components } from '../generated/api.js';
import { config } from '../config.js';
import { prisma } from '../db.js';

type S = components['schemas'];
type Tx = Prisma.TransactionClient;

// Crockford-base32 zonder I, L, O en U: niets om te verwarren bij overtypen.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Verificatiecode als 7K3M-9QX2-HD4P: 12 tekens, 60 bits toeval. */
export function newCertificateCode(): string {
  const chars = Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]);
  return [0, 4, 8].map((i) => chars.slice(i, i + 4).join('')).join('-');
}

/** Code zoals de gebruiker ze intypt: kleine letters, spaties of zonder streepjes mag ook. */
export function normalizeCode(input: string): string {
  const raw = input.toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return raw.length === 12 ? [raw.slice(0, 4), raw.slice(4, 8), raw.slice(8)].join('-') : raw;
}

export const verifyUrl = (code: string) => `${config.certificateVerifyUrl.replace(/\/$/, '')}/${code}`;

export function toCertificate(c: Certificate): S['Certificate'] {
  return {
    id: c.id,
    code: c.code,
    target_type: c.target_type,
    target_id: c.target_id,
    title: c.title,
    recipient_name: c.recipient_name,
    issued_at: c.issued_at.toISOString(),
    revoked_at: c.revoked_at?.toISOString() ?? null,
    verify_url: verifyUrl(c.code),
  };
}

async function issue(tx: Tx, userId: string, targetType: EnrollmentTargetType, targetId: string, title: string) {
  const exists = await tx.certificate.findUnique({
    where: { user_id_target_type_target_id: { user_id: userId, target_type: targetType, target_id: targetId } },
    select: { id: true },
  });
  if (exists) return;
  const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { first_name: true, last_name: true } });
  // skipDuplicates: een gelijktijdige uitreiking voor dezelfde cursus wint gewoon.
  await tx.certificate.createMany({
    data: [
      {
        user_id: userId,
        target_type: targetType,
        target_id: targetId,
        title,
        recipient_name: `${user.first_name} ${user.last_name}`.trim(),
        code: newCertificateCode(),
      },
    ],
    skipDuplicates: true,
  });
}

/**
 * Wordt opgeroepen als een cursus voor een cursist op 100% komt. Reikt het certificaat voor de
 * cursus uit, en voor elk leertraject met die cursus dat daardoor af is.
 * Een certificaat blijft, ook als de cursus later weer onder 100% zakt.
 */
export async function issueCertificatesForCompletedCourse(tx: Tx, userId: string, courseId: string) {
  const course = await tx.course.findUniqueOrThrow({ where: { id: courseId }, select: { title: true } });
  await issue(tx, userId, 'course', courseId, course.title);
  await issueProgramCertificates(tx, userId, courseId);
}

/**
 * Certificaten voor de leertrajecten waarin de cursist (actief) ingeschreven is en die af zijn:
 * alle verplichte cursussen op 100% (alle cursussen als er geen verplichte zijn). Conceptcursussen
 * tellen niet mee, zoals in de voortgang van het traject. Met `courseId` enkel de trajecten met die cursus.
 */
async function issueProgramCertificates(tx: Tx, userId: string, courseId?: string) {
  const now = new Date();
  const enrolledPrograms = await tx.enrollment.findMany({
    where: { user_id: userId, target_type: 'program', status: 'active', OR: [{ expires_at: null }, { expires_at: { gt: now } }] },
    select: { target_id: true },
  });
  if (!enrolledPrograms.length) return;
  const programs = await tx.learningProgram.findMany({
    where: {
      id: { in: enrolledPrograms.map((e) => e.target_id) },
      status: { not: 'draft' },
      ...(courseId ? { items: { some: { course_id: courseId } } } : {}),
    },
    select: { id: true, title: true, items: { select: { course_id: true, is_required: true, course: { select: { status: true } } } } },
  });
  for (const p of programs) {
    const items = p.items.filter((i) => i.course.status !== 'draft');
    const counted = items.some((i) => i.is_required) ? items.filter((i) => i.is_required) : items;
    if (!counted.length) continue;
    const done = await tx.courseProgress.count({
      where: { user_id: userId, course_id: { in: counted.map((i) => i.course_id) }, percent_complete: 100 },
    });
    if (done === counted.length) await issue(tx, userId, 'program', p.id, p.title);
  }
}

/**
 * Inhalen wat niet bij het afwerken zelf uitgereikt werd: cursussen die al af waren voor er
 * certificaten bestonden, of een traject waarin de cursist pas ingeschreven werd toen alles al af was.
 */
export async function catchUpCertificates(userId: string) {
  await prisma.$transaction(async (tx) => {
    const [completed, have] = await Promise.all([
      tx.courseProgress.findMany({ where: { user_id: userId, percent_complete: 100 }, select: { course_id: true, course: { select: { title: true } } } }),
      tx.certificate.findMany({ where: { user_id: userId, target_type: 'course' }, select: { target_id: true } }),
    ]);
    const issued = new Set(have.map((c) => c.target_id));
    for (const c of completed) if (!issued.has(c.course_id)) await issue(tx, userId, 'course', c.course_id, c.course.title);
    await issueProgramCertificates(tx, userId);
  });
}

// ---------------------------------------------------------------- pdf

const NAVY = rgb(0x04 / 255, 0x16 / 255, 0x1f / 255);
const COPPER = rgb(0xc5 / 255, 0x85 / 255, 0x4f / 255);
const GREY = rgb(0.38, 0.42, 0.45);

/**
 * De standaardlettertypes van pdf kennen enkel WinAnsi (West-Europese tekens). Andere tekens
 * worden zonder accent getoond, of als ? als dat ook niet lukt.
 */
function printable(font: PDFFont, text: string): string {
  const set = new Set(font.getCharacterSet());
  return [...text]
    .map((ch) => {
      if (set.has(ch.codePointAt(0)!)) return ch;
      const plain = ch.normalize('NFD').replace(/\p{M}/gu, '');
      return [...plain].every((c) => set.has(c.codePointAt(0)!)) && plain ? plain : '?';
    })
    .join('');
}

/** Tekst verkleinen tot ze op de breedte past. */
function fit(font: PDFFont, text: string, size: number, maxWidth: number): number {
  let s = size;
  while (s > 10 && font.widthOfTextAtSize(text, s) > maxWidth) s -= 1;
  return s;
}

export async function certificatePdf(c: Certificate): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Certificaat ${c.title}`);
  doc.setAuthor('Delta Blueprint');
  doc.setSubject(`Certificaat ${c.code}`);
  doc.setCreationDate(c.issued_at);
  const page = doc.addPage([841.89, 595.28]); // A4 liggend
  const { width, height } = page.getSize();
  const serif = await doc.embedFont(StandardFonts.TimesRoman);
  const serifBold = await doc.embedFont(StandardFonts.TimesRomanBold);
  const sans = await doc.embedFont(StandardFonts.Helvetica);
  const sansBold = await doc.embedFont(StandardFonts.HelveticaBold);

  const centered = (text: string, y: number, font: PDFFont, size: number, color = NAVY, maxWidth = width - 160) => {
    const t = printable(font, text);
    const s = fit(font, t, size, maxWidth);
    page.drawText(t, { x: (width - font.widthOfTextAtSize(t, s)) / 2, y, size: s, font, color });
  };

  page.drawRectangle({ x: 0, y: 0, width, height, color: rgb(1, 1, 1) });
  page.drawRectangle({ x: 24, y: 24, width: width - 48, height: height - 48, borderColor: NAVY, borderWidth: 2 });
  page.drawRectangle({ x: 32, y: 32, width: width - 64, height: height - 64, borderColor: COPPER, borderWidth: 0.75 });

  centered('DELTA BLUEPRINT', height - 96, sansBold, 14, COPPER);
  centered('Certificaat', height - 160, serifBold, 46);
  centered('Hierbij verklaren wij dat', height - 215, sans, 13, GREY);
  centered(c.recipient_name, height - 270, serifBold, 36);
  page.drawLine({
    start: { x: width / 2 - 170, y: height - 284 },
    end: { x: width / 2 + 170, y: height - 284 },
    thickness: 0.75,
    color: COPPER,
  });
  centered(c.target_type === 'program' ? 'met succes het leertraject heeft afgerond' : 'met succes de cursus heeft afgerond', height - 318, sans, 13, GREY);
  centered(c.title, height - 362, serif, 26);

  const date = new Intl.DateTimeFormat('nl-BE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Brussels' }).format(c.issued_at);
  page.drawText(printable(sans, `Uitgereikt op ${date}`), { x: 80, y: 92, size: 11, font: sans, color: NAVY });
  const codeLine = `Certificaatcode ${c.code}`;
  page.drawText(codeLine, { x: width - 80 - sansBold.widthOfTextAtSize(codeLine, 11), y: 92, size: 11, font: sansBold, color: NAVY });
  const url = printable(sans, `Controleer op ${verifyUrl(c.code)}`);
  page.drawText(url, { x: width - 80 - sans.widthOfTextAtSize(url, 9), y: 76, size: 9, font: sans, color: GREY });

  return doc.save();
}
