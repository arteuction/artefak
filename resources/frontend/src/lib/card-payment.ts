import axios from 'axios';

/** Something that the person can solve. The message is for them. */
export class CardProblem extends Error {}

export interface CardFormHandle {
    /** Stripe accepts it for one payment only, so every payment needs a new one. */
    paymentMethod(): Promise<string>;
    /** Opens the window of the bank (3-D Secure), and returns after the person has confirmed. */
    confirm(clientSecret: string): Promise<void>;
}

export type CardPayment = { payment_method_id: string } | { payment_intent_id: string };

/** What the API answers when the bank asks for a confirmation. */
function toConfirm(error: unknown): { payment_intent_id: string; client_secret: string } | null {
    const data = axios.isAxiosError(error) && error.response?.status === 402 ? error.response.data : null;
    return data?.code === 'confirmation_required' ? data : null;
}

/** `send` is called again with the confirmed payment when the bank asks for a confirmation. */
export async function payWithCard<T>(card: CardFormHandle | null, send: (payment: CardPayment) => Promise<T>): Promise<T> {
    if (!card) throw new CardProblem('Please enter your card first.');
    const payment_method_id = await card.paymentMethod();
    try {
        return await send({ payment_method_id });
    } catch (error) {
        const bank = toConfirm(error);
        if (!bank) throw error;
        await card.confirm(bank.client_secret);
        return send({ payment_intent_id: bank.payment_intent_id });
    }
}
