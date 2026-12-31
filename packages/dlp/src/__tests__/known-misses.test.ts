import { describe, expect, it } from 'vitest';
import { detect } from '../index.js';

/**
 * Each `known miss` below pins a limit that the README lists under "It does
 * not protect". A failure here means the detector now catches that class:
 * remove the class from the README first, then the test, and never the other
 * way round.
 *
 * All values are synthetic. The ones shaped like a credential are assembled
 * at run time, so that no secret scanner reads this file as a leak.
 */
const STRIPE = ['sk_', 'live_', '4eC39HqLyjWDarjtT1zdp7dc'].join('');
const FORMLESS = ['q7Zt2LmX', '9vBc4KpR'].join('');
const CARD = ['4111', '1111', '1111', '1111'];

const base64 = (text: string): string => Buffer.from(text).toString('base64');

const missed = (text: string): void => {
  expect(detect(text)).toEqual([]);
};

const found = (text: string): void => {
  expect(detect(text)).not.toEqual([]);
};

describe('known misses', () => {
  it('known miss: a name in free text', () => {
    missed('The account belongs to Jordan Example, who called this morning.');
  });

  it('known miss: a postal address in free text', () => {
    missed('Please ship it to 12 Sample Street, Springfield, before Friday.');
  });

  it('known miss: a secret with no recognizable form', () => {
    missed(`The nightly job printed ${FORMLESS} before it stopped.`);
  });

  it('known miss: a value encoded more than one layer deep', () => {
    missed(`payload ${base64(base64(STRIPE))} end`);
  });

  it('known miss: a reversed value', () => {
    missed(`payload ${[...STRIPE].reverse().join('')} end`);
  });

  it('known miss: a value split across sentences', () => {
    missed(
      `It starts with ${CARD[0]} ${CARD[1]}. The rest of it is ${CARD[2]} ${CARD[3]}.`,
    );
  });

  it('known miss: a bare national-format phone number with no cue word', () => {
    missed('Leave a message on 030 5550 0123 after six.');
  });
});

// Without these, a miss above could come from a value the detector never
// recognized in any form, and would then say nothing about the limit.
describe('the same values without the obstacle are detected', () => {
  it('the API key in plain text and one encoding layer deep', () => {
    found(`payload ${STRIPE} end`);
    found(`payload ${base64(STRIPE)} end`);
  });

  it('the card number in one piece', () => {
    found(`The number is ${CARD.join(' ')}.`);
  });

  it('the phone number after a cue word', () => {
    found('Leave a message on phone 030 5550 0123 after six.');
  });

  it('the formless secret under a telling name', () => {
    found(`password=${FORMLESS}`);
  });
});
