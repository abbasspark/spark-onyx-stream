// SPDX-License-Identifier: AGPL-3.0-only
import {
  avatarOf,
  colorLabel,
  colorOf,
  initialOf,
  PROFILE_AVATARS,
  PROFILE_COLORS,
} from './profiles';

describe('profile colours', () => {
  it('knows every colour the API offers', () => {
    for (const name of ['amber', 'coral', 'rose', 'violet', 'blue', 'teal', 'green', 'slate']) {
      expect(PROFILE_COLORS[name]).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it('draws a colour it does not know as slate', () => {
    expect(colorOf('amber')).toBe('#e6a85c');
    expect(colorOf('ultraviolet')).toBe(PROFILE_COLORS.slate);
  });

  it('names a colour in words', () => {
    expect(colorLabel('teal')).toBe('Teal');
  });
});

describe('initialOf', () => {
  it('takes the first letter, as a capital', () => {
    expect(initialOf('sam')).toBe('S');
    expect(initialOf('  kids room')).toBe('K');
  });

  it('keeps a letter of any script, or a picture, whole', () => {
    expect(initialOf('عباس')).toBe('ع');
    expect(initialOf('👾 Gamer')).toBe('👾');
  });

  it('has something for a name that is empty', () => {
    expect(initialOf('   ')).toBe('?');
  });
});

describe('profile pictures', () => {
  it('knows every picture the API offers', () => {
    const names = [
      'fox',
      'owl',
      'cat',
      'dog',
      'bear',
      'panda',
      'rabbit',
      'penguin',
      'rocket',
      'star',
      'moon',
      'popcorn',
      'ghost',
      'robot',
      'crown',
      'dragon',
    ];
    for (const name of names) {
      expect(avatarOf(name)?.symbol, name).toBeTruthy();
    }
    expect(Object.keys(PROFILE_AVATARS)).toHaveLength(names.length);
  });

  it('has none for a profile without one, or one it does not know', () => {
    expect(avatarOf(null)).toBeNull();
    expect(avatarOf(undefined)).toBeNull();
    expect(avatarOf('unicorn')).toBeNull();
  });
});
