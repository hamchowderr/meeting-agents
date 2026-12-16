/**
 * What a seller needs per industry, in plain data: starting numbers, the question to ask
 * about each problem, and the offer that fixes it. Browser-safe: the web app may import it.
 * Starting numbers are estimates from public research on a few businesses per industry, so
 * the sheet always labels them as guesses.
 */
export const PROBLEMS = ['calls', 'speed', 'booking', 'quotes', 'repeat', 'page', 'found', 'reviews', 'options', 'tracking', 'admin'] as const
export type Problem = (typeof PROBLEMS)[number]

export type Offer = { name: string; does: string; price: string; changeIf: string }

const BUCKET = '$1,250 for a 10-hour Bucket'
const RETAINER = 'Retainer, from $1,500 a month'

export const PROBLEM_INFO: Record<Problem, { name: string; means: string; ask: string; offer: Offer }> = {
  calls: {
    name: 'Missed calls',
    means: 'calls only, limited hours, or a promise of 24/7 with no sign of who answers',
    ask: 'What happens when someone calls and nobody can pick up?',
    offer: { name: 'Missed-call reply and booking', does: 'Texts anyone whose call was missed, with a link to book.', price: BUCKET, changeIf: 'a person already answers every call' },
  },
  speed: {
    name: 'Slow replies',
    means: 'a form or message that ends with a wait, such as "we will get back to you"',
    ask: 'How long until a person replies to a new form, chat or ad lead?',
    offer: { name: 'Instant reply and booking', does: 'Replies to each new lead in seconds with a link to book, and alerts the salesperson.', price: BUCKET, changeIf: 'they already reply within minutes' },
  },
  booking: {
    name: 'Hard to book',
    means: 'no way for a visitor to pick a time themselves',
    ask: 'Can people book a time themselves, and how many do not show?',
    offer: { name: 'Booking and reminders', does: 'Lets people book themselves, then confirms, reminds and recovers no-shows.', price: BUCKET, changeIf: 'they need to speak to each person before booking' },
  },
  quotes: {
    name: 'Open quotes',
    means: 'quotes or estimates given with no sign of follow-up',
    ask: 'What happens to a quote that does not get a yes?',
    offer: { name: 'Quote follow-up', does: 'Contacts everyone who got a quote until they say yes or no.', price: BUCKET, changeIf: 'every open quote already gets regular follow-up' },
  },
  repeat: {
    name: 'Past customers',
    means: 'a membership, plan or repeat service that cannot be joined or renewed online, or no reason given to come back',
    ask: 'What brings a past customer back, and when did you last contact the whole list?',
    offer: { name: 'Rebooking reminders', does: 'Reminds people when they are due and makes joining or renewing simple.', price: BUCKET, changeIf: 'they have no past customer list they may contact' },
  },
  page: {
    name: 'Weak landing page',
    means: 'unclear offer, several competing actions, or no clear next step',
    ask: 'Where do your ads send people, and does that page repeat the offer?',
    offer: { name: 'Landing page', does: "One page that repeats the ad's offer, with one action.", price: BUCKET, changeIf: 'they do not run ads' },
  },
  found: {
    name: 'Hard to find',
    means: 'little information for someone searching, such as no service or area pages',
    ask: 'Besides ads, how do new people find you?',
    offer: { name: 'Search visibility fixes', does: 'Checks how the business shows up in Google and AI answers, then fixes the gaps found.', price: BUCKET, changeIf: 'search already brings enough work' },
  },
  reviews: {
    name: 'Few reviews',
    means: 'no reviews shown, or only old ones',
    ask: 'How do you ask for reviews, and when was the last one?',
    offer: { name: 'Review requests', does: 'Asks every customer for a review after the job.', price: BUCKET, changeIf: 'everyone is already asked' },
  },
  options: {
    name: 'One price only',
    means: 'a single option where packages or add-ons would fit',
    ask: 'Does every buyer see more than one option or add-on?',
    offer: { name: 'Good, better, best quotes', does: 'Builds three-option quotes from one set of details.', price: BUCKET, changeIf: 'every quote already has options' },
  },
  tracking: {
    name: 'No lead tracking',
    means: 'several phone numbers, forms or channels with no sign they end up in one place',
    ask: 'Do you know which source brought each sale, and what it cost?',
    offer: { name: 'Lead tracking', does: 'Puts every lead in one place with its source, stage and result.', price: BUCKET, changeIf: 'they already trust their numbers by source' },
  },
  admin: {
    name: 'Repeat admin',
    means: 'hiring for office work, or paper, PDF or phone steps a customer must repeat',
    ask: "Where does the team's time go on work that repeats every week?",
    offer: { name: 'Admin automation', does: 'Moves repeat work between their tools: intake, documents, invoices and reports.', price: RETAINER, changeIf: 'there is only one small task to fix; then use a 10-hour Bucket at $1,250' },
  },
}

export type Industry = {
  id: string
  name: string
  match: RegExp
  customer: string
  job: string
  /** Enquiries a month, share that buy, dollars per sale. Null when nothing is known. */
  start: { leads: number; conv: number; sale: number } | null
  /** Problems this industry usually has, most common first. */
  likely: Problem[]
  ask: Partial<Record<Problem, string>>
  note: string | null
}

/** Narrow trades come before broad ones, so "dental implants" is not read as general dental. */
export const INDUSTRIES: Industry[] = [
  {
    id: 'implants',
    name: 'Dental implants',
    match: /dental implant|all.on.(4|four|x)|full.arch/i,
    customer: 'patient',
    job: 'case',
    start: { leads: 75, conv: 0.08, sale: 25000 },
    likely: ['quotes', 'page', 'speed'],
    ask: { quotes: 'Of the patients shown a full plan, how many accept within 30 days, and who follows up with the rest?', repeat: 'Who else in your records was told they need this and never scheduled?' },
    note: 'Privacy: agree on a business associate agreement before touching patient records. Page and process work needs no patient data.',
  },
  {
    id: 'medspa',
    name: 'Med spa',
    match: /med(ical)? ?spa|botox|filler|aesthetic|laser hair/i,
    customer: 'patient',
    job: 'visit',
    start: { leads: 120, conv: 0.3, sale: 500 },
    likely: ['repeat', 'booking', 'speed'],
    ask: { repeat: 'Of your injectable patients, how many come back within four months? What reminds them?' },
    note: 'Privacy: agree on a business associate agreement before touching patient records.',
  },
  {
    id: 'chiro',
    name: 'Chiropractic',
    match: /chiropract/i,
    customer: 'patient',
    job: 'visit',
    start: { leads: 50, conv: 0.3, sale: 75 },
    likely: ['admin', 'speed', 'repeat'],
    ask: { admin: 'Which tools do you pay for each month, and who on the team owns them?' },
    note: 'Privacy: agree on a business associate agreement before touching patient records.',
  },
  {
    id: 'pt',
    name: 'Physical therapy',
    match: /physical therap|physiotherap/i,
    customer: 'patient',
    job: 'visit',
    start: { leads: 65, conv: 0.43, sale: 168 },
    likely: ['admin', 'speed', 'repeat'],
    ask: { repeat: 'Of patients who start a plan of care, how many finish it?', admin: 'How many hours a week do the front desk and therapists spend on repeat admin?' },
    note: 'Privacy: agree on a business associate agreement before touching patient records.',
  },
  {
    id: 'injury',
    name: 'Personal injury law',
    match: /personal injury|car accident|injury (law|attorney)/i,
    customer: 'client',
    job: 'case',
    start: { leads: 230, conv: 0.11, sale: 12000 },
    likely: ['calls', 'tracking', 'admin'],
    ask: { calls: 'How many people contact you between 9 pm and 8 am, and how many of those sign?', tracking: 'Do you know the cost of a signed case for each ad channel?', admin: 'How many hours does one medical chronology take, and who builds it?' },
    note: 'Confidentiality: build inside the firm\'s own accounts, with a lawyer reviewing anything that leaves the firm.',
  },
  {
    id: 'immigration',
    name: 'Immigration law',
    match: /immigration/i,
    customer: 'client',
    job: 'matter',
    start: { leads: 460, conv: 0.18, sale: 5500 },
    likely: ['calls', 'admin', 'page'],
    ask: { calls: 'When a family member calls after hours about someone detained, what happens?', admin: 'How much of a closer\'s day goes to explaining fees, payment plans and documents?' },
    note: 'The two firms behind the lead number were about 120 and 800 a month. Replace it first. Keep client files in the firm\'s own accounts.',
  },
  {
    id: 'estate',
    name: 'Estate planning law',
    match: /estate plan|living trust|probate/i,
    customer: 'client',
    job: 'plan',
    start: { leads: 40, conv: 0.2, sale: 7500 },
    likely: ['booking', 'tracking', 'quotes'],
    ask: { booking: 'How many people register for a seminar, how many attend, and how many book a consult?', tracking: 'Which channel fills seminars best?' },
    note: 'Keep client files in the firm\'s own accounts.',
  },
  {
    id: 'roofing',
    name: 'Roofing',
    match: /roof/i,
    customer: 'customer',
    job: 'roof',
    start: { leads: 90, conv: 0.25, sale: 15000 },
    likely: ['speed', 'quotes', 'reviews'],
    ask: { speed: 'How long after someone finishes the form does a person call them?', quotes: 'How many estimates are waiting for a decision right now?' },
    note: 'Roofs rarely repeat, so look at speed, unsigned estimates and reviews before repeat business.',
  },
  {
    id: 'plumbing',
    name: 'Plumbing',
    match: /plumb|drain|water heater|sewer/i,
    customer: 'customer',
    job: 'job',
    start: { leads: 550, conv: 0.62, sale: 500 },
    likely: ['calls', 'repeat', 'admin'],
    ask: { calls: 'What happens to a call at 7 pm, on a Saturday, or while dispatch is on another line?', repeat: 'How many members do you have, and how many join in a month?' },
    note: 'Margin here is net profit. One extra job usually keeps more than that, because overhead is already paid.',
  },
  {
    id: 'hvac',
    name: 'HVAC',
    match: /hvac|air condition|heating|furnace|heat pump/i,
    customer: 'customer',
    job: 'job',
    start: { leads: 500, conv: 0.6, sale: 900 },
    likely: ['repeat', 'quotes', 'calls'],
    ask: { repeat: 'How many club members do you have, and how many renew each year?', quotes: 'How many install quotes are out right now, and what happens if nobody books?' },
    note: 'These numbers are for repairs and service. Install-only companies: start near 18% of quotes booked at about $12,000 each.',
  },
  {
    id: 'kitchenbath',
    name: 'Kitchen and bath',
    match: /kitchen|bath(room)? remodel|cabinet|countertop/i,
    customer: 'customer',
    job: 'project',
    start: { leads: 130, conv: 0.2, sale: 20000 },
    likely: ['quotes', 'page', 'speed'],
    ask: { quotes: 'Out of 10 in-home visits, how many sign that day, how many later, and what do the rest receive?', page: 'Where does the ad with the starting price send people?' },
    note: 'The two businesses behind the lead number were very different sizes (60 and 200 to 400 a month). Replace it first.',
  },
  {
    id: 'remodel',
    name: 'Design-build and whole home',
    match: /design.build|home remodel|renovation|home addition|general contractor/i,
    customer: 'client',
    job: 'project',
    start: { leads: 30, conv: 0.18, sale: 87500 },
    likely: ['page', 'speed', 'quotes'],
    ask: { page: 'How many consults did the last ads produce, and did they come by DM, form or calendar?', quotes: 'What happens to a consult that does not sign?' },
    note: 'One project can cover the fee, so keep the offer about one or two more signed projects a year.',
  },
  {
    id: 'invisalign',
    name: 'Invisalign and general dental',
    match: /dentist|dental(?! implant)|invisalign|orthodon/i,
    customer: 'patient',
    job: 'case',
    start: { leads: 60, conv: 0.12, sale: 4250 },
    likely: ['speed', 'booking', 'quotes'],
    ask: { speed: 'When the ad form fills, who calls, how fast, and how many are never reached?' },
    note: 'Privacy: agree on a business associate agreement before touching patient records.',
  },
]

export const OTHER: Industry = { id: 'other', name: 'Other', match: /(?!)/, customer: 'customer', job: 'sale', start: null, likely: ['speed', 'quotes', 'admin'], ask: {}, note: null }

export function industryById(id: string | null | undefined): Industry {
  return INDUSTRIES.find((i) => i.id === id) ?? OTHER
}

/** The industry the text names most, at least `atLeast` times: a long page may mention any trade in passing. */
export function guessIndustry(text: string, atLeast = 1): Industry {
  const scored = INDUSTRIES.map((i) => ({ i, n: text.match(new RegExp(i.match.source, 'gi'))?.length ?? 0 })).sort((a, b) => b.n - a.n)
  return scored[0]!.n >= atLeast ? scored[0]!.i : OTHER
}

/** The fix, as the seller says it in "If ..., how much would sales go up?" */
const GAIN: Record<Problem, string> = {
  calls: 'every missed call got a reply in seconds',
  speed: 'every lead got a reply in seconds and could book',
  booking: 'people could book themselves and no-shows dropped',
  quotes: 'every open quote was followed up until a yes or no',
  repeat: 'past customers heard from you when they were due',
  page: 'your ads opened a page that made the same offer',
  found: 'more people found you without an ad',
  reviews: 'every happy customer left a review',
  options: 'every buyer saw three options',
  tracking: 'you knew which source brought each sale',
  admin: 'the team got those admin hours back',
}

/** Eight questions in call order: goal, the numbers, the likely problem, the gain, then budget and who decides. */
export function callQuestions(ind: Industry, problems: Problem[]): string[] {
  const focus = problems.find((p) => p !== 'speed' && p !== 'calls') ?? ind.likely.find((p) => p !== 'speed' && p !== 'calls') ?? 'quotes'
  const top = problems[0] ?? ind.likely[0]!
  return [
    'What do you want the next 12 months to look like, and why does it matter now?',
    'What do you spend on ads a month, and how many leads come in?',
    'How many of those do you actually speak to, and how fast?',
    `How many get a price from you, and how many become a ${ind.job}?`,
    `What is an average ${ind.job} worth, and what do you keep after costs?`,
    ind.ask[focus] ?? PROBLEM_INFO[focus].ask,
    `If ${GAIN[top]}, how much would sales go up?`,
    'What have you tried, what is the budget, and who else decides?',
  ]
}
