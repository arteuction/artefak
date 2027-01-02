import { deflateSync, crc32 } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { act, becomeAdmin, mistakes, newPerson, register, stripe, STRIPE, type Person } from './people';

/**
 * From an empty platform to a paid sale and a won lot, with the browser only. Every person has a window of their own.
 * Stripe is the stand-in of this directory, everything else is real: website, API, database, storage, mail, live bids.
 */
test.describe.configure({ mode: 'serial' });

const run = Date.now().toString(36);
const DIRECT = `The sea ${run}`;
const AUCTIONED = `The mountain ${run}`;
const AUCTION = `An evening in January ${run}`;
let admin: Person, artist: Person, buyer: Person, bidder: Person;

/** A picture of 600 × 400 points in one colour. */
function picture(colour: number): Buffer {
    const chunk = (type: string, data: Buffer) => {
        const body = Buffer.concat([Buffer.from(type), data]);
        const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
        size.writeUInt32BE(data.length); sum.writeUInt32BE(crc32(body));
        return Buffer.concat([size, body, sum]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(600, 0); header.writeUInt32BE(400, 4); header.set([8, 2], 8);
    const rows = Buffer.alloc(400 * 1801, colour);
    for (let y = 0; y < 400; y++) rows[y * 1801] = 0;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/** The value of a field for date and time, some minutes from now. */
const inMinutes = (minutes: number) => {
    const date = new Date(Date.now() + minutes * 60_000);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

test.beforeAll(async ({ browser }) => {
    admin = await newPerson(browser, 'Admin Ivanova');
    artist = await newPerson(browser, 'Artist Petrov');
    buyer = await newPerson(browser, 'Buyer Dimitrova');
    bidder = await newPerson(browser, 'Bidder Kolev');
});

test.afterAll(async () => {
    expect(mistakes).toEqual([]);
    expect((await stripe()).problems).toEqual([]);
    for (const { page } of [admin, artist, buyer, bidder]) await page.context().close();
});

test('four people register and confirm their addresses', async () => {
    await Promise.all([admin, artist, buyer, bidder].map(register));
    await becomeAdmin(admin);
    await admin.page.goto('/admin');
    await expect(admin.page.getByRole('navigation', { name: 'Administration' })).toBeVisible();
    await buyer.page.goto('/admin');
    await expect(buyer.page.getByText('Only administrators can open this page.')).toBeVisible();
});

test('one of them becomes an artist', async () => {
    const { page } = artist;
    await page.goto('/dashboard/profile');
    await page.getByLabel('About you', { exact: true }).fill('Paints the sea.');
    await page.getByLabel('Tell us about your work').fill('Oil on canvas, for ten years.');
    await page.getByRole('button', { name: 'Send the application' }).click();
    await expect(page.getByText('We are reading your application')).toBeVisible();

    await admin.page.goto('/admin/applications?status=submitted');
    await act(admin.page, 'Approve', artist.name);

    await page.reload();
    await expect(page.getByRole('heading', { name: 'Your public profile' })).toBeVisible();
});

test('the artist adds two works with pictures and offers them for sale', async () => {
    const { page } = artist;
    for (const [title, colour] of [[DIRECT, 0x50], [AUCTIONED, 0xa0]] as const) {
        await page.goto('/dashboard/artworks/new');
        await page.getByLabel('Title').fill(title);
        await page.getByLabel('Dimensions').fill('60 × 40 cm');
        await page.getByRole('button', { name: 'Save artwork' }).click();
        await expect(page.getByRole('heading', { name: title })).toBeVisible();

        await page.locator('.artwork-image-upload input[type=file]').first().setInputFiles({ name: 'work.png', mimeType: 'image/png', buffer: picture(colour) });
        await page.getByRole('button', { name: /^Upload 1 file/ }).click();
        await expect(page.getByText('Image uploaded successfully.')).toBeVisible();

        await page.getByRole('button', { name: 'Submit for review' }).click();
        // Leaving the page too early would stop the request.
        const submitted = page.waitForResponse((answer) => answer.url().endsWith('/submit') && answer.ok());
        await page.getByRole('button', { name: 'Confirm submission' }).click();
        await submitted;
        await page.goto('/dashboard');
        await page.getByRole('link', { name: `Sell: ${title}` }).click();
        if (title === DIRECT) {
            await page.getByRole('radio', { name: /^Directly/ }).check();
        } else {
            await page.getByRole('radio', { name: /^In an auction/ }).check();
            await page.getByLabel(/^Starting bid/).fill('100');
        }
        await page.getByRole('button', { name: 'Save' }).click();
        await expect(page.getByRole('heading', { name: 'My sales' })).toBeVisible();
        await act(page, 'Submit', title);
    }
    for (const title of [DIRECT, AUCTIONED]) {
        await admin.page.goto('/admin/lots');
        for (const step of ['Start the check', 'Approve', 'Put in the catalogue']) await act(admin.page, step, title);
        if (title === DIRECT) await act(admin.page, 'Put on sale', title);
    }
});

test('a buyer makes an offer, the artist accepts it, and the buyer pays', async () => {
    const { page } = buyer;
    await page.goto('/artworks');
    await page.getByRole('link', { name: DIRECT }).first().click();
    const shown = page.getByRole('img', { name: DIRECT });
    await expect(shown).toBeVisible();
    expect(await shown.evaluate(async (image: HTMLImageElement) => { await image.decode(); return image.naturalWidth; })).toBeGreaterThan(100);
    await page.getByRole('button', { name: 'Make an offer' }).click();
    await page.getByLabel(/^Offer price/).fill('250.05');
    await page.getByRole('dialog').getByRole('button', { name: /^(Submit|Send)/ }).click();
    await expect(page.getByText('You have an active offer on this artwork.')).toBeVisible();

    await artist.page.goto('/gallery/offers');
    await artist.page.getByRole('button', { name: 'Respond' }).click();
    await artist.page.getByRole('button', { name: 'Accept as-is' }).click();
    await expect(artist.page.getByText('Accepted')).toBeVisible();

    await page.goto('/offers');
    await page.getByRole('button', { name: 'Pay now' }).click();
    await expect(page).toHaveURL(new RegExp(`^${STRIPE}/pay/`));
    await expect(page.getByText('250.05 EUR')).toBeVisible();
    await page.getByRole('link', { name: 'Back' }).click();
    await expect(page.getByText('The payment was cancelled. Nothing was charged.')).toBeVisible();

    await page.getByRole('button', { name: 'Pay now' }).click();
    await page.getByRole('button', { name: 'Pay', exact: true }).click();
    await expect(page.getByText('The offer is marked as paid as soon as Stripe confirms the payment.')).toBeVisible();
    await expect(async () => { await page.reload(); await expect(page.getByText('Payment complete')).toBeVisible({ timeout: 2000 }); }).toPass();
    expect((await stripe()).sessions).toHaveLength(1); // the second click opened the same page

    await artist.page.goto('/dashboard/sales');
    await expect(artist.page.getByRole('listitem').filter({ hasText: DIRECT })).toContainText('Sold for €250.05. The buyer has paid.');

    for (const [label, value] of [['Name', 'B. Buyer'], ['Street and number', 'Main St 1'], ['Postal code', '3700'], ['City', 'Vidin']]) await page.getByLabel(new RegExp(`^${label}`)).fill(value);
    await page.getByLabel(/^Country/).selectOption('BG');
    await page.getByRole('button', { name: 'Save address' }).click();
    await expect(page.getByText('We are preparing the shipment to this address.')).toBeVisible();
    await admin.page.goto('/admin/direct-sales');
    await admin.page.getByRole('button', { name: `Record the shipment: ${DIRECT}` }).click();
    await admin.page.getByLabel('Carrier').fill('Speedy');
    await admin.page.getByLabel('Tracking number', { exact: true }).fill('T-1');
    await admin.page.getByRole('button', { name: 'It was shipped' }).click();
    await expect(admin.page.getByRole('row').filter({ hasText: DIRECT })).toContainText('Shipped');
    await page.reload();
    await expect(page.getByText('Sent with Speedy. Tracking number: T-1')).toBeVisible();
});

test('the staff sees the shares, and money that was given back', async () => {
    const { page } = admin;
    const [{ payment_intent: payment }] = (await stripe()).sessions;
    const open = async () => {
        await page.goto('/admin/settlements');
        const row = page.getByRole('row').filter({ hasText: DIRECT });
        await expect(row).toHaveCount(1); // although Stripe sent the event twice
        await expect(row).toContainText('€250.05');
        await row.getByRole('button', { name: /details/i }).click();
        return page.getByRole('list', { name: 'Shares' });
    };
    // 45, 45 and 10 percent of 25,005 cents. The cent that is left goes to the share that lost most by rounding.
    await expect(await open()).toContainText(/€112\.52.*€112\.52.*€25\.01/);

    expect((await fetch(`${STRIPE}/refund/${payment}?cents=10000`, { method: 'POST' })).ok).toBe(true);
    await expect(async () => {
        await open();
        await expect(page.getByRole('list', { name: 'Refunds' }).getByRole('listitem')).toHaveCount(1, { timeout: 2000 });
    }).toPass();
    await expect(page.getByRole('list', { name: 'Refunds' })).toContainText('€100.00');
});

test('two people bid against each other, and the better bid wins', async () => {
    const { page } = admin;
    await page.goto('/admin/auctions/new');
    await page.getByLabel('Title').fill(AUCTION);
    await page.getByLabel('Start', { exact: true }).fill(inMinutes(1));
    await page.getByLabel('End', { exact: true }).fill(inMinutes(120));
    await page.getByRole('button', { name: 'Create' }).click();
    await expect(page.getByRole('heading', { name: AUCTION })).toBeVisible();
    await page.getByRole('button', { name: `Add: ${AUCTIONED}` }).click();
    await act(page, 'Publish', AUCTION);
    await act(page, 'Start the bidding', AUCTION);

    for (const { page: room } of [buyer, bidder]) {
        await room.goto('/auctions');
        await room.getByRole('heading', { name: AUCTION }).locator('../..').getByRole('link', { name: 'Join Live' }).click();
        await expect(room.getByText('Connected')).toBeVisible();
    }
    const bid = async (person: Person, amount: string, card: string) => {
        await person.page.getByRole('textbox', { name: 'Card number' }).fill(card);
        await person.page.getByTestId('bid-input').fill(amount);
        await person.page.getByTestId('bid-submit').click();
    };
    await bid(buyer, '99', '4242 4242 4242 4242');
    await expect(buyer.page.getByTestId('rejected-banner')).toContainText('€100.00');
    await bid(buyer, '120', '4242 4242 4242 4242');
    await expect(buyer.page.getByTestId('confirmed-banner')).toContainText('€120.00');
    await expect(bidder.page.getByText('€120.00').first()).toBeVisible(); // without a reload

    await bid(bidder, '150', '4000 0000 0000 0002');
    await expect(bidder.page.getByTestId('rejected-banner')).toContainText('declined');
    await bid(bidder, '150', '4000 0025 0000 3155'); // the bank asks for a confirmation
    await expect(bidder.page.getByTestId('confirmed-banner')).toContainText('€150.00');
    await expect(buyer.page.getByTestId('outbid-banner')).toContainText('€150.00');

    await page.reload();
    await act(page, 'Close the auction', AUCTION);
    await expect(bidder.page.getByText('You won this lot.')).toBeVisible();
    await expect(buyer.page.getByText('You won this lot.')).toBeHidden();

    await bidder.page.getByRole('link', { name: 'See your won lots' }).click();
    const won = bidder.page.getByRole('listitem').filter({ hasText: AUCTIONED });
    await expect(won).toContainText('€150.00');
    await expect(won).toContainText('The amount is reserved on your card.');
    await buyer.page.goto('/wins');
    await expect(buyer.page.getByText('No won lots yet')).toBeVisible();

    // The bank of the one who lost gets the money back, and nobody has paid for a lot yet.
    await expect.poll(async () => (await stripe()).payments.filter(({ metadata }) => metadata.auction_id).map(({ amount, status, amount_received }) => [amount, status, amount_received]), { timeout: 30_000 })
        .toEqual([[12_000, 'canceled', 0], [15_000, 'requires_capture', 0]]);
});
