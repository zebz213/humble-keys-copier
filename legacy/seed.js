/* Test fixture: three fake orders stored exactly the way Humble caches them
   (localStorage "v2|<gamekey>" holding LZString.compressToUTF16(JSON)). */
(function () {
  const order = (gamekey, title, category, created, tpks) => ({
    gamekey,
    created,
    product: { category, human_name: title },
    tpkd_dict: { all_tpks: tpks },
  });

  const steam = (name, keyindex, extra) =>
    Object.assign({ machine_name: 'steam', key_type: 'steam', keyindex, human_name: name }, extra || {});

  const scenario = new URLSearchParams(window.location.search).get('scenario');

  const failureOrders = [
    order('fail01', 'Humble Choice December 2026', 'subscriptioncontent', '2026-12-02T18:00:00', [
      steam('Flaky Game', 0),
      steam('Broken Game', 1),
      steam('Object Game', 2),
    ]),
  ];

  const mainOrders = [
    order('nov2026', 'Humble Choice November 2026', 'subscriptioncontent', '2026-11-04T18:00:00', [
      steam('Steam Revealed One', 0, { redeemed_key_val: 'AAAAA-BBBBB-CCCCC' }),
      steam('Steam Pending One', 1),
      steam('Steam Pending Two', 2),
      steam('Keyless Game', 3, { direct_redeem: true }),
      { machine_name: 'gog', key_type: 'gog', keyindex: 4, human_name: 'GOG Pending' },
    ]),
    order('oct2026', 'Humble Choice October 2026', 'subscriptioncontent', '2026-10-07T18:00:00', [
      steam('Oct One', 0, { redeemed_key_val: 'DDDDD-EEEEE-FFFFF' }),
      steam('Oct Two', 1, { redeemed_key_val: 'GGGGG-HHHHH-IIIII' }),
      steam('Oct Three', 2, { redeemed_key_val: 'JJJJJ-KKKKK-LLLLL' }),
    ]),
    order('bundle1', 'Some Bundle', 'bundle', '2026-05-01T18:00:00', [
      steam('Gift Thing', 0, { is_gift: true, redeemed_key_val: 'https://www.humblebundle.com/gift?key=GIFTKEY' }),
      steam('Bundle Revealed', 1, { redeemed_key_val: 'MMMMM-NNNNN-OOOOO' }),
    ]),
  ];

  const orders = scenario === 'failures' ? failureOrders : mainOrders;

  localStorage.clear();
  for (const item of orders) {
    localStorage.setItem('v2|' + item.gamekey, LZString.compressToUTF16(JSON.stringify(item)));
  }

  window.__copied = [];
  try {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText(text) {
          window.__copied.push(text);
          return Promise.resolve();
        },
      },
    });
  } catch (err) {
    /* leave the real clipboard in place */
  }
})();
