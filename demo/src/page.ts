import { html, type Html } from './html.js';
import type { Stock } from './shop.js';

export interface Notice {
  text: string;
  problem: boolean;
}

interface PageInput extends Stock {
  notice: Notice | undefined;
  /** The step of the story that comes next. */
  now: number;
  unwindUrl: string;
  token: string;
}

/** The whole shop on one page, as plain HTML forms. */
export function shopPage(input: PageInput): string {
  const { products, customers, orders, notice, now, unwindUrl, token } = input;
  const categories = [...new Set(products.map(({ category }) => category))];
  const productList = products.map(({ id, name }) => html`<option value="${id}">${name}</option>`);
  const customerList = customers.map(
    ({ id, email }) => html`<option value="${id}">${email}</option>`,
  );
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="darkreader-lock" />
        <title>Demo shop</title>
        <link rel="icon" href="/icon.png" type="image/png" />
        <link rel="stylesheet" href="/shop.css" />
        <script src="/theme.js"></script>
      </head>
      <body>
        <header>
          <img src="/icon.png" alt="" width="32" height="32" />
          <h1>A small game shop</h1>
          <span class="tag">Prices and people are made up</span>
          <button id="theme" type="button" class="accent" hidden>${icon('')}</button>
        </header>
        <main>
          ${notice ? showNotice(notice) : ''}
          <section>
            <form class="intro" method="post" action="/story">
              <div>
                <h2>Try this</h2>
                <p>Make a mistake, let the day go on, and then undo only the mistake.</p>
              </div>
              <button class="accent" aria-describedby="story">
                ${icon('M8 5v14l11-7z')} Play the story for me
              </button>
              <small id="story">Does steps 1 to 3 and a little more.</small>
            </form>
            <ol class="steps">
              ${step(
                1 === now,
                'Make the mistake',
                html`The manager wants to make all games a little more expensive, but types 10
                  instead of 1.1. Press <b>Change prices</b>.`,
              )}
              ${step(
                2 === now,
                'Let a colleague react',
                html`An assistant notices GTA Vice City and sets it to 12. Press <b>Set price</b>.`,
              )}
              ${step(
                3 === now,
                'Let customers order',
                html`Two customers order GTA VI at the wrong price. Press <b>Order</b> twice.`,
              )}
              ${step(
                4 === now,
                'Undo the mistake',
                html`Open <a href="${unwindUrl}" target="_blank" rel="noopener">Unwind</a> and undo
                  what the manager did. Sign in with the access token <code>${token}</code>.`,
              )}
              ${step(
                5 === now,
                'See what is left',
                html`Come back here and reload the page. The orders and the assistant’s price are
                still there.`,
              )}
            </ol>
          </section>
          <div class="columns">
            <div class="people">
              ${person(
                'Manager',
                'Looks after prices and stock',
                1,
                now,
                html`<form method="post" action="/prices">
                    ${field(
                      'Prices of all',
                      html`<select name="category">
                        ${categories.map((name) => html`<option>${name}</option>`)}
                      </select>`,
                    )}
                    ${field('Times', html`<input name="factor" value="10" inputmode="decimal" required />`)}
                    <button>Change prices</button>
                  </form>
                  <form method="post" action="/stock">
                    ${field(
                      'Take out of stock',
                      html`<select name="product">
                        ${productList}
                      </select>`,
                    )}
                    ${field('How many', html`<input name="quantity" value="5" inputmode="numeric" required />`)}
                    <button class="quiet">Take out</button>
                  </form>
                  <form class="short" method="post" action="/customers/delete">
                    ${field(
                      'Customer',
                      html`<select name="customer">
                        ${customerList}
                      </select>`,
                    )}
                    <button class="danger">Delete customer</button>
                  </form>`,
              )}
              ${person(
                'Assistant',
                'Corrects single prices',
                2,
                now,
                html`<form method="post" action="/price">
                  ${field(
                    'Product',
                    html`<select name="product">
                      ${products.map(({ id, name }) => (name === 'GTA Vice City' ? html`<option value="${id}" selected>${name}</option>` : html`<option value="${id}">${name}</option>`))}
                    </select>`,
                  )}
                  ${field('New price', html`<input name="price" value="12" inputmode="decimal" required />`)}
                  <button>Set price</button>
                </form>`,
              )}
              ${person(
                'Customers',
                'Buy at the price of the moment',
                3,
                now,
                html`<form class="long" method="post" action="/orders">
                  ${field(
                    'Who',
                    html`<select name="customer">
                      ${customerList}
                    </select>`,
                  )}
                  ${field(
                    'What',
                    html`<select name="product">
                      ${productList}
                    </select>`,
                  )}
                  ${field('How many', html`<input name="quantity" value="1" inputmode="numeric" required />`)}
                  <button>Order</button>
                </form>`,
              )}
            </div>
            <div class="tables">
              <section>
                <h2 id="products">Products</h2>
                <div class="scroll" role="region" aria-labelledby="products" tabindex="0">
                  <table>
                    <tr>
                      <th>Name</th>
                      <th>Category</th>
                      <th class="number">Price</th>
                      <th class="number">In stock</th>
                    </tr>
                    ${products.map(
                      ({ name, category, price, stock }) =>
                        html`<tr>
                          <td>${name}</td>
                          <td><span class="tag">${category}</span></td>
                          <td class="number">${money(price)}</td>
                          <td class="number">${stock}</td>
                        </tr>`,
                    )}
                  </table>
                </div>
              </section>
              <section>
                <h2 id="orders">Latest orders</h2>
                <div class="scroll" role="region" aria-labelledby="orders" tabindex="0">
                  <table>
                    <tr>
                      <th>Customer</th>
                      <th>Product</th>
                      <th class="number">Price paid</th>
                    </tr>
                    ${orders.map(
                      ({ email, name, quantity, price }) =>
                        html`<tr>
                          <td>${email}</td>
                          <td>${quantity} × ${name}</td>
                          <td class="number">${money(price)}</td>
                        </tr>`,
                    )}
                  </table>
                </div>
              </section>
            </div>
          </div>
        </main>
      </body>
    </html>`.text;
}

/** A popup that doesn't cover the forms. Good news goes away by itself, see shop.css. */
function showNotice({ text, problem }: Notice): Html {
  return html`<dialog
    open
    class="${problem ? 'notice problem' : 'notice'}"
    aria-label="What happened"
  >
    ${icon(problem ? 'M12 4 2.5 20h19zM12 10v4M12 17v.1' : 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M8 12l3 3 5-6')}
    <p role="${problem ? 'alert' : 'status'}">${problem ? '' : 'Done: '}${text}.</p>
    <form method="dialog"><button aria-label="Close">${icon('M6 6l12 12M18 6 6 18')}</button></form>
  </dialog>`;
}

/** A picture drawn with lines. It only decorates, so screen readers skip it. */
function icon(path: string): Html {
  return html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}" /></svg>`;
}

function step(current: boolean, title: string, text: Html): Html {
  return html`<li aria-current="${current ? 'step' : 'false'}">
    <h3>${title}</h3>
    <p>${text}</p>
  </li>`;
}

/** What one person can do, and in which step of the story they do it. */
function person(name: string, task: string, step: number, now: number, forms: Html): Html {
  return html`<section class="${step === now ? 'now' : ''}">
    <div class="person">
      <span class="face" aria-hidden="true">${name.slice(0, 1)}</span>
      <div>
        <h2>${name}</h2>
        <p>${task}</p>
      </div>
      <span class="tag">Step ${step}</span>
    </div>
    ${forms}
  </section>`;
}

function field(label: string, control: Html): Html {
  return html`<label>${label} ${control}</label>`;
}

/** 4000000.00 is hard to read, 4,000,000.00 is not. */
function money(price: string): string {
  return Number(price).toLocaleString('en', { minimumFractionDigits: 2 });
}
