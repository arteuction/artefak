/* Takes the place of https://js.stripe.com in the browser test. The card field is a plain one: only for numbers that Stripe publishes for tests. */
(function () {
    const METHODS = { 4242424242424242: 'pm_card_visa', 4000002500003155: 'pm_card_threeDSecure2Required', 4000000000000002: 'pm_card_chargeDeclined' };
    window.Stripe = function (key) {
        if (key !== 'pk_test_stand_in') throw new Error('The stand-in for Stripe has its own key');
        return {
            _registerWrapper() {},
            elements() {
                return {
                    create() {
                        const field = Object.assign(document.createElement('input'), { placeholder: 'Card number' });
                        field.setAttribute('aria-label', 'Card number');
                        const listeners = {};
                        return {
                            field,
                            on(name, listener) { listeners[name] = listener; },
                            mount(place) { place.append(field); setTimeout(() => listeners.ready?.(), 50); },
                            focus() { field.focus(); },
                            destroy() { field.remove(); },
                        };
                    },
                };
            },
            async createPaymentMethod({ card }) {
                const id = METHODS[card.field.value.replace(/\s/g, '')];
                return id ? { paymentMethod: { id } } : { error: { type: 'validation_error', message: 'Your card number is incomplete.' } };
            },
            async handleNextAction({ clientSecret }) {
                const { ok } = await fetch(`http://localhost:12111/confirm/${clientSecret}`, { method: 'POST' });
                return ok ? {} : { error: { type: 'card_error', message: 'The bank did not confirm the payment.' } };
            },
        };
    };
    window.Stripe.version = 'stand-in';
})();
