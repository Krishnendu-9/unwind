import { html, type Html } from './html.js';
import type { Stock } from './shop.js';

export interface Notice {
  text: string;
  problem: boolean;
}

interface PageInput extends Stock {
  notice: Notice | undefined;
  unwindUrl: string;
  token: string;
}

/** The whole shop on one page, as plain HTML forms. */
export function shopPage(input: PageInput): string {
  const { products, customers, orders, notice, unwindUrl, token } = input;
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
        <title>Demo shop</title>
        <link rel="icon" href="data:," />
        <link rel="stylesheet" href="/shop.css" />
      </head>
      <body>
        <main>
          <h1>A small shop</h1>
          <p>
            Everything here is made up. Make a mistake, let the day go on, and then undo only the
            mistake.
          </p>
          ${notice ? showNotice(notice) : ''}
          <section class="story">
            <h2>Try this</h2>
            <ol>
              <li>
                Rahul wants to make all shoes a little more expensive, but types 10 instead of 1.1.
                Press
                <b>Change prices</b>.
              </li>
              <li>Priya notices the blue shoe and sets it to 42. Press <b>Set price</b>.</li>
              <li>Two customers order a red shoe at the wrong price. Press <b>Order</b> twice.</li>
              <li>
                Open <a href="${unwindUrl}" target="_blank" rel="noopener">Unwind</a> and undo what
                Rahul did. Sign in with any name and the access token <code>${token}</code>.
              </li>
              <li>
                Come back here and reload the page. The orders and Priya’s price are still there.
              </li>
            </ol>
            <form method="post" action="/story">
              <button class="quiet">Play the story for me</button> does steps 1 to 3 and a little
              more.
            </form>
          </section>
          <div class="desks">
            ${desk(
              'Rahul',
              html`<form method="post" action="/prices">
                  ${field(
                    'Prices of all',
                    html`<select name="category">
                      ${categories.map((name) => html`<option>${name}</option>`)}
                    </select>`,
                  )}
                  ${field('times', html`<input name="factor" value="10" size="4" inputmode="decimal" required />`)}
                  <button>Change prices</button>
                </form>
                <form method="post" action="/stock">
                  ${field(
                    'Take out of stock',
                    html`<select name="product">
                      ${productList}
                    </select>`,
                  )}
                  ${field('how many', html`<input name="quantity" value="5" size="4" inputmode="numeric" required />`)}
                  <button>Take out</button>
                </form>
                <form method="post" action="/customers/delete">
                  ${field(
                    'Customer',
                    html`<select name="customer">
                      ${customerList}
                    </select>`,
                  )}
                  <button>Delete customer</button>
                </form>`,
            )}
            ${desk(
              'Priya',
              html`<form method="post" action="/price">
                ${field(
                  'Product',
                  html`<select name="product">
                    ${products.map(({ id, name }) => (name === 'Blue shoe' ? html`<option value="${id}" selected>${name}</option>` : html`<option value="${id}">${name}</option>`))}
                  </select>`,
                )}
                ${field('New price', html`<input name="price" value="42" size="6" inputmode="decimal" required />`)}
                <button>Set price</button>
              </form>`,
            )}
            ${desk(
              'Customers',
              html`<form method="post" action="/orders">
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
                ${field('how many', html`<input name="quantity" value="1" size="4" inputmode="numeric" required />`)}
                <button>Order</button>
              </form>`,
            )}
          </div>
          <div class="tables">
            <section>
              <h2>Products</h2>
              <table>
                <tr>
                  <th>Name</th>
                  <th>Price</th>
                  <th>In stock</th>
                </tr>
                ${products.map(
                  ({ name, price, stock }) =>
                    html`<tr>
                      <td>${name}</td>
                      <td>${price}</td>
                      <td>${stock}</td>
                    </tr>`,
                )}
              </table>
            </section>
            <section>
              <h2>Latest orders</h2>
              <table>
                <tr>
                  <th>Customer</th>
                  <th>Product</th>
                  <th>Price paid</th>
                </tr>
                ${orders.map(
                  ({ email, name, quantity, price }) =>
                    html`<tr>
                      <td>${email}</td>
                      <td>${quantity} × ${name}</td>
                      <td>${price}</td>
                    </tr>`,
                )}
              </table>
            </section>
          </div>
        </main>
      </body>
    </html>`.text;
}

function showNotice({ text, problem }: Notice): Html {
  return problem
    ? html`<p class="notice problem" role="alert">${text}.</p>`
    : html`<p class="notice" role="status">Done: ${text}.</p>`;
}

function desk(title: string, forms: Html): Html {
  return html`<section>
    <h2>${title}</h2>
    ${forms}
  </section>`;
}

function field(label: string, control: Html): Html {
  return html`<label>${label} ${control}</label>`;
}
