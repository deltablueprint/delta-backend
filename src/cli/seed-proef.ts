// Proefaanbod uit het commerciële voorstel (december 2026): drie cursussen met een lege
// proefstructuur, het leertraject Delta All-In en de vijf producten met hun prijzen.
//
//   npm run seed:proef            (lokaal)
//   node dist/cli/seed-proef.js   (in productie, in de container)
//
// Veilig om opnieuw te draaien: bestaande cursussen (op slug) en producten (op naam) worden
// overgeslagen. Prijzen zijn excl. 21% btw.
import type { ExperienceLevel, Prisma } from '@prisma/client';
import { prisma } from '../db.js';

type CourseSeed = { slug: string; title: string; subtitle: string; description: string; level: ExperienceLevel; modules: string[] };

const COURSES: CourseSeed[] = [
  {
    slug: 'etf-beleggen',
    title: 'ETF Beleggen',
    subtitle: 'Rustig vermogen opbouwen met weinig tijd per maand',
    description: 'De complete videocursus ETF beleggen. Je leert zelf beleggen in plaats van het uit handen te geven, met een mindsetles in elke module en een quiz na elke module.',
    level: 'beginner',
    modules: ['Waarom zelf beleggen', 'Wat een ETF is', 'Je eigen portefeuille', 'Volhouden op de lange termijn'],
  },
  {
    slug: 'basis-optiebeleggen',
    title: 'Basis Optiebeleggen',
    subtitle: 'Maandelijks premie ontvangen als inkomen',
    description: 'De basiscursus optiebeleggen: hoe je met opties elke maand premie ontvangt, naast je vermogen. Mindset: rust houden bij je eerste winsten en verliezen.',
    level: 'intermediate',
    modules: ['Wat opties zijn', 'Puts verkopen', 'Covered calls', 'Je eerste maand premie'],
  },
  {
    slug: 'optiebeleggen-insights',
    title: 'Optiebeleggen Insights',
    subtitle: 'Al onze strategieën voor maandelijks inkomen',
    description: 'De uitgebreide cursus met alle inzichten over optiebeleggen. Onze strategieën voor maandelijks inkomen van begin tot eind uitgelegd. Mindset: verliezen beperken en je emoties de baas blijven.',
    level: 'expert',
    modules: ['Strategieën voor maandelijks inkomen', 'Spreads en risico vastzetten', 'Posities beheren en bijsturen', 'Verliezen beperken'],
  },
];

const placeholder = (course: string, module: string, les: string) =>
  `*Proefles.* Hier komt de les **${les}** uit de module *${module}* van ${course}.\n\nDe video en de tekst worden later toegevoegd.`;

async function seedCourse(c: CourseSeed) {
  const existing = await prisma.course.findUnique({ where: { slug: c.slug } });
  if (existing) {
    console.log(`Cursus ${c.title} bestaat al, overgeslagen.`);
    return existing;
  }
  let minutes = 0;
  const modules: Prisma.ModuleCreateWithoutCourseInput[] = c.modules.map((m, mi) => {
    const lessons: Prisma.LessonCreateWithoutModuleInput[] = [
      { title: `Introductie: ${m}`, type: 'text', position: 1, duration_minutes: 6, is_preview: mi === 0, body: placeholder(c.title, m, `Introductie: ${m}`) },
      { title: `${m} in de praktijk`, type: 'text', position: 2, duration_minutes: 10, body: placeholder(c.title, m, `${m} in de praktijk`) },
      { title: 'Mindset: omgaan met winst en verlies', type: 'text', position: 3, duration_minutes: 5, body: placeholder(c.title, m, 'Mindset') },
      {
        title: `Quiz: ${m}`, type: 'quiz', position: 4, duration_minutes: 4,
        body: 'Proefquiz. Beantwoord de vraag om de module af te ronden.',
        quiz: {
          create: {
            pass_percent: 70,
            max_attempts: null,
            questions: {
              create: [{
                position: 1, type: 'single_choice', body: 'Wat is het belangrijkste bij beleggen volgens Delta Blueprint?',
                options: ['Hoe je met verlies omgaat', 'Zo snel mogelijk winst maken', 'Elke dag handelen'], correct_options: [0],
                explanation: 'Winst maken lukt iedereen; het verschil zit in hoe je met verlies omgaat.',
              }],
            },
          },
        },
      },
    ];
    minutes += lessons.reduce((s, l) => s + (l.duration_minutes ?? 0), 0);
    return { title: m, position: mi + 1, lessons: { create: lessons } };
  });
  const course = await prisma.course.create({
    data: {
      slug: c.slug, title: c.title, subtitle: c.subtitle, description: c.description, level: c.level,
      is_sequential: true, status: 'published', published_at: new Date(), estimated_minutes: minutes,
      modules: { create: modules },
    },
  });
  console.log(`Cursus ${c.title} aangemaakt.`);
  return course;
}

const courses = [];
for (const c of COURSES) courses.push(await seedCourse(c));
const [etf, basis, insights] = courses;

let allIn = await prisma.learningProgram.findUnique({ where: { slug: 'delta-all-in' } });
if (!allIn) {
  allIn = await prisma.learningProgram.create({
    data: {
      slug: 'delta-all-in',
      title: 'Delta All-In',
      description: 'Van €1 per dag naar All-In: ETF Beleggen, Basis Optiebeleggen en Optiebeleggen Insights, met een jaar lang 1-op-1 begeleiding.',
      is_sequential: true, status: 'published', published_at: new Date(),
      items: { create: courses.map((c, i) => ({ course_id: c.id, position: i + 1, is_required: true })) },
    },
  });
  console.log('Leertraject Delta All-In aangemaakt.');
}

const wave = await prisma.software.findUniqueOrThrow({ where: { code: 'wave-trade' } });

type ProductSeed = Omit<Prisma.ProductCreateInput, 'grants'> & { grants: { grant_type: 'course' | 'program' | 'tool'; grant_id: string }[] };
const PRODUCTS: ProductSeed[] = [
  { name: 'ETF Beleggen', description: '€1 per dag. Complete videocursus ETF beleggen, mindsetles in elke module en de maandelijkse nieuwsbrief.', type: 'subscription', billing_interval: 'year', installments_allowed: true, price_cents: 36500, grants: [{ grant_type: 'course', grant_id: etf.id }] },
  { name: 'Basis Optiebeleggen', description: 'Basiscursus optiebeleggen: maandelijks premie ontvangen als inkomen. Jaarabonnement.', type: 'subscription', billing_interval: 'year', installments_allowed: true, price_cents: 125000, grants: [{ grant_type: 'course', grant_id: basis.id }] },
  { name: 'Optiebeleggen Insights', description: 'Uitgebreide cursus met al onze strategieën voor maandelijks inkomen. Jaarabonnement.', type: 'subscription', billing_interval: 'year', installments_allowed: true, price_cents: 250000, grants: [{ grant_type: 'course', grant_id: insights.id }] },
  { name: 'Wave Trade software', description: 'De software die wij ook in onze video’s gebruiken: marktklimaat, screeners, opties-activiteit en posities.', type: 'subscription', billing_interval: 'month', price_cents: 7500, grants: [{ grant_type: 'tool', grant_id: wave.id }] },
  { name: 'Delta All-In', description: 'Een jaar lang alles: alle cursussen, 1-op-1 begeleiding, community-dagen en Wave Trade. Nooit extra kosten.', type: 'subscription', billing_interval: 'year', installments_allowed: true, price_cents: 450000, grants: [{ grant_type: 'program', grant_id: allIn.id }, { grant_type: 'tool', grant_id: wave.id }] },
];

for (const { grants, ...p } of PRODUCTS) {
  if (await prisma.product.findFirst({ where: { name: p.name } })) {
    console.log(`Product ${p.name} bestaat al, overgeslagen.`);
    continue;
  }
  await prisma.product.create({ data: { ...p, vat_percent: 21, grants: { create: grants } } });
  console.log(`Product ${p.name} aangemaakt (€${(Number(p.price_cents) / 100).toFixed(2)} excl. btw).`);
}

await prisma.$disconnect();
