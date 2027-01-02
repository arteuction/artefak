import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type Browser, type Page } from '@playwright/test';

const MAILBOX = process.env.MAILBOX ?? 'http://localhost:8025';
export const STRIPE = 'http://localhost:12111';
const FIRST_ADMIN = process.env.FIRST_ADMIN ?? 'docker compose -f docker-compose.nestjs.yml -f docker-compose.browser-test.yml exec -T api node dist/commands/first-admin.js';
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const STRIPE_SCRIPT = readFileSync(new URL('./stripe/browser.js', import.meta.url), 'utf8');

/** What went wrong in any of the windows. A page can look right and still have thrown. */
export const mistakes: string[] = [];

export type Person = { name: string; email: string; password: string; page: Page };
export type Payment = { id: string; status: string; amount: number; amount_received: number; metadata: Record<string, string> };
export type StripeState = { sessions: { id: string; payment_intent: string | null }[]; payments: Payment[]; refunds: { amount: number }[]; problems: string[] };

/** A person with a browser of their own. */
export async function newPerson(browser: Browser, name: string): Promise<Person> {
    const context = await browser.newContext();
    await context.route('https://js.stripe.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body: STRIPE_SCRIPT }));
    const page = await context.newPage();
    page.on('pageerror', (error) => mistakes.push(`${name}, ${page.url()}: ${error.message}`));
    page.on('response', (answer) => { if (answer.status() >= 500) mistakes.push(`${name}: ${answer.status()} ${answer.url()}`); });
    const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    return { name, email: `${name.toLowerCase().replace(/\W/g, '-')}-${tag}@example.com`, password: `${tag}-Aa1`, page };
}

/** The newest link of this kind in the mailbox of a person. */
async function linkFor({ email }: Person, path: string): Promise<string> {
    let link: string | undefined;
    await expect(async () => {
        const { messages = [] } = await (await fetch(`${MAILBOX}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)).json() as { messages?: { ID: string }[] };
        for (const { ID } of messages) {
            const { HTML = '' } = await (await fetch(`${MAILBOX}/api/v1/message/${ID}`)).json() as { HTML?: string };
            link ??= new RegExp(`https?://[^"\\s]*${path}[^"\\s]*`).exec(HTML)?.[0].replaceAll('&amp;', '&');
        }
        expect(link, `a message with ${path} for ${email}`).toBeTruthy();
    }).toPass({ timeout: 30_000 });
    return link!;
}

/** Registers on the website and confirms the address with the link from the mailbox. */
export async function register(person: Person): Promise<void> {
    const { page } = person;
    await page.goto('/register');
    await page.getByLabel('Name').fill(person.name);
    await page.getByLabel('Email').fill(person.email);
    await page.getByLabel(/^Password/).fill(person.password);
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page).not.toHaveURL(/register/);
    await page.goto(await linkFor(person, '/verify-email'));
    await expect(page.getByText('Your address is confirmed.')).toBeVisible();
}

export async function signIn({ page, email, password }: Person): Promise<void> {
    await page.goto('/login');
    await page.getByLabel('Email').fill(email);
    await page.getByLabel('Password').fill(password);
    await page.locator('form').getByRole('button', { name: 'Sign in' }).click();
    await expect(page).not.toHaveURL(/login/);
}

/** The command of the installation. The role counts from the next sign-in on. */
export async function becomeAdmin(person: Person): Promise<void> {
    const said = execSync(`${FIRST_ADMIN} ${person.email}`, { cwd: ROOT, encoding: 'utf8' });
    expect(said).toContain('is an admin now');
    await person.page.evaluate(() => localStorage.clear());
    await person.page.context().clearCookies();
    await signIn(person);
}

/** Presses a button, and answers its question with the same button. */
export async function act(page: Page, label: string, about: string): Promise<void> {
    const name = `${label}: ${about}`;
    await page.getByRole('button', { name, exact: true }).click();
    const question = page.getByRole('form', { name, exact: true });
    await question.getByRole('button', { name: label, exact: true }).click();
    await expect(question).toBeHidden();
}

export const stripe = async (): Promise<StripeState> => await (await fetch(`${STRIPE}/state`)).json() as StripeState;
