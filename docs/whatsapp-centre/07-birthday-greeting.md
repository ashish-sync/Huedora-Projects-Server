# Birthday greeting

One card, `birthday_greeting`, sent automatically from 8:00 AM on the day (later, up to 7:00 PM, only if the server was down then), once a year.

- **Who:** people in the Contact Directory, people under a Service Provider, and active employees. Never a Service Provider itself.
- **Only when** their record has a Date of Birth and the tick "Agreed to receive WhatsApp greetings". Anyone who later stops these messages on WhatsApp is not greeted again.
- **Picture:** the Tylo card with the person's name, made as the message goes out and given only to Meta. If a name can't be shown (for example, not in English letters, or far too long), a card reading "Dear Friend" goes instead: `/brand/tylo-birthday-card.jpg` on the website.

## Replies and pauses

| What happened | What Tylo One does |
|---|---|
| Thank You Tylo, or any message within two days of the card | Noted; greeted again next year |
| Stop Greetings | Birthday cards stop at once; camp messages do not |
| Meta could not reach the number, or not delivered in 30 days | Tick comes off; the record says "Please check the number" |
| Delivered, no answer in 30 days | Greeted once more next year; the tick comes off after two in a row |
| Held back by Meta's own limit | Not counted |

Ticking again on the record restarts the greetings, except for a number that said stop.

## Submit to Meta

Category **Marketing**, language English, header **Image** (upload a card with a sample name), and two **quick reply** buttons, in this order: `Thank You Tylo`, `Stop Greetings`. The submit script does not cover it, because of the picture.

```text
Happy Birthday, {{1}}!

Thank you for being associated with Tylo Care. We wish you good health, happiness and a wonderful year ahead.

Warm wishes from all of us at Tylo Care.
```

Sample: 1. Asha Patil

## Switch on

1. Release the website first, so the card's address works.
2. Wait for Meta's approval, then refresh the templates in WhatsApp Centre.
3. Set `BIRTHDAY_WHATSAPP_ENABLED=true` in the server `.env` and restart.
