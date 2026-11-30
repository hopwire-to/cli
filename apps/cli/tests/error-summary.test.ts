import { describe, expect, it } from 'vitest'
import { summarizeError } from '../src/mcp/error-summary.js'

const LARAVEL_PAGE = `<!DOCTYPE html>
<html lang="en" class="auto">
<!--
Illuminate\\Http\\Client\\ConnectionException: cURL error 6: Could not resolve host: api.example.test for https://api.example.test/graphql in file /var/www/html/vendor/laravel/framework/src/Illuminate/Http/Client/PendingRequest.php on line 930

#0 /var/www/html/vendor/laravel/framework/src/Illuminate/Support/helpers.php(248): Illuminate\\Http\\Client\\PendingRequest-&gt;Illuminate\\Http\\Client\\{closure}()
#1 /var/www/html/vendor/laravel/framework/src/Illuminate/Http/Client/PendingRequest.php(892): retry()
#2 /var/www/html/app/Helpers/ApiHelper.php(1460): Illuminate\\Http\\Client\\PendingRequest-&gt;post()
#3 /var/www/html/app/Http/Controllers/LoginController.php(116): App\\Helpers\\ApiHelper::authorize()
#4 /var/www/html/vendor/laravel/framework/src/Illuminate/Routing/Controller.php(54): App\\Http\\Controllers\\LoginController-&gt;login()
#5 {main}
-->
<head><title>Internal Server Error</title></head>
<body>${'x'.repeat(200_000)}</body></html>`

describe('summarizeError', () => {
    it('reads the exception, location and own frames from the comment of a Laravel error page', () => {
        expect(summarizeError(LARAVEL_PAGE, 'text/html; charset=UTF-8')).toEqual({
            format: 'php-comment',
            exception: 'Illuminate\\Http\\Client\\ConnectionException',
            message: 'cURL error 6: Could not resolve host: api.example.test for https://api.example.test/graphql',
            location: '/var/www/html/vendor/laravel/framework/src/Illuminate/Http/Client/PendingRequest.php:930',
            appFrames: [
                '/var/www/html/app/Helpers/ApiHelper.php(1460): Illuminate\\Http\\Client\\PendingRequest->post()',
                '/var/www/html/app/Http/Controllers/LoginController.php(116): App\\Helpers\\ApiHelper::authorize()',
                '{main}',
            ],
            totalFrames: 6,
        })
    })

    it('reads Laravel debug JSON with a trace', () => {
        const body = JSON.stringify({
            message: 'Division by zero',
            exception: 'DivisionByZeroError',
            file: '/app/app/Services/Invoice.php',
            line: 42,
            trace: [
                {
                    file: '/app/app/Http/Controllers/InvoiceController.php',
                    line: 18,
                    class: 'App\\Services\\Invoice',
                    type: '->',
                    function: 'total',
                },
                {
                    file: '/app/vendor/laravel/framework/src/Illuminate/Routing/Controller.php',
                    line: 54,
                    function: 'callAction',
                },
            ],
        })
        expect(summarizeError(body, 'application/json')).toEqual({
            format: 'json',
            exception: 'DivisionByZeroError',
            message: 'Division by zero',
            location: '/app/app/Services/Invoice.php:42',
            appFrames: ['/app/app/Http/Controllers/InvoiceController.php:18 App\\Services\\Invoice->total()'],
            totalFrames: 2,
        })
    })

    it('reads problem details and nested error objects', () => {
        expect(
            summarizeError(
                JSON.stringify({ title: 'Upstream failed', detail: 'payments timed out' }),
                'application/problem+json'
            )
        ).toMatchObject({ exception: 'Upstream failed', message: 'payments timed out' })
        expect(
            summarizeError(JSON.stringify({ error: { type: 'api_error', message: 'boom' } }), 'application/json')
        ).toMatchObject({ exception: 'api_error', message: 'boom' })
    })

    it('reads the stack of the Express default error page', () => {
        const page =
            '<!DOCTYPE html><html><head><title>Error</title></head><body><pre>TypeError: Cannot read properties of undefined (reading &#39;id&#39;)<br> &nbsp; &nbsp;at handler (/srv/app/routes/hooks.js:12:20)<br> &nbsp; &nbsp;at Layer.handle (/srv/app/node_modules/express/lib/router/layer.js:95:5)</pre></body></html>'
        expect(summarizeError(page, 'text/html')).toEqual({
            format: 'express',
            exception: 'TypeError',
            message: "Cannot read properties of undefined (reading 'id')",
            location: 'handler (/srv/app/routes/hooks.js:12:20)',
            appFrames: ['handler (/srv/app/routes/hooks.js:12:20)'],
            totalFrames: 2,
        })
    })

    it('reads the Django debug page', () => {
        const page =
            '<html><head><title>KeyError at /hooks/</title></head><body><pre class="exception_value">&#x27;customer&#x27;</pre><table><tr><th scope="row">Exception Location:</th><td><span class="fname">/srv/shop/views.py</span>, line 31, in hook</td></tr></table></body></html>'
        expect(summarizeError(page, 'text/html')).toMatchObject({
            format: 'django',
            exception: 'KeyError',
            message: "'customer'",
            location: '/srv/shop/views.py , line 31, in hook',
        })
    })

    it('falls back to the title and heading of any other page, and gives null for nothing', () => {
        expect(
            summarizeError(
                '<html><head><title>502 Bad Gateway</title></head><body><h1>nginx</h1></body></html>',
                'text/html'
            )
        ).toMatchObject({ format: 'html', message: '502 Bad Gateway: nginx' })
        expect(summarizeError('upstream connect error', 'text/plain')).toBeNull()
        expect(summarizeError('{"ok":false}', 'application/json')).toBeNull()
    })

    it('shortens a long message and escapes control characters', () => {
        const summary = summarizeError(JSON.stringify({ message: `a‮${'b'.repeat(1000)}` }), 'application/json')
        expect(summary?.message).toMatch(/^a\\u\{202e\}b+…$/)
        expect(summary?.message?.length).toBeLessThanOrEqual(601)
    })

    describe('any other framework, from the visible text', () => {
        it('reads a Laravel 13 page, whose details sit behind inline CSS and in attributes that contain ">"', () => {
            const page = `<!DOCTYPE html>
<html lang="en">
<head><title>Laravel</title><style>${'.x{color:red}'.repeat(6_000)}</style></head>
<body>
<div x-data="{ copied: false, async copy() { if (a > b) { this.copied = true } } }" class="flex">
  <script>const markdown = '# ErrorException - Internal Server Error\\n\\nUndefined array key \\u0022amount\\u0022'</script>
  <h1 class="text-3xl">ErrorException</h1>
  <span data-tippy-content="app/Services/OrderPayments.php:25">app/Services/OrderPayments.php<span>:25</span></span>
  <p class="text-xl">Undefined array key &quot;amount&quot;</p>
  <div>Exception trace</div>
  <span>vendor/laravel/framework/src/Illuminate/Foundation/Bootstrap/HandleExceptions.php<span>:267</span></span>
  <span>app/Services/OrderPayments.php<span>:25</span></span>
  <span>app/Http/Controllers/StripeWebhookController.php<span>:30</span></span>
  <span>vendor/laravel/framework/src/Illuminate/Routing/ControllerDispatcher.php<span>:46</span></span>
</div>
</body></html>`
            expect(page.indexOf('ErrorException</h1>')).toBeGreaterThan(64 * 1024)
            const summary = summarizeError(page, 'text/html; charset=utf-8')
            expect(summary).toMatchObject({
                format: 'text',
                exception: 'ErrorException',
                location: 'app/Services/OrderPayments.php:25',
                appFrames: ['app/Services/OrderPayments.php:25', 'app/Http/Controllers/StripeWebhookController.php:30'],
                totalFrames: 4,
            })
            expect(summary?.message).toContain('Undefined array key "amount"')
            expect(summary?.message).not.toContain('copied')
        })

        it('reads a plain-text Node stack without taking <anonymous> for a tag', () => {
            const text = [
                "TypeError: Cannot read properties of undefined (reading 'toFixed')",
                '    at handleStripe (/srv/shop/hooks/stripe.js:26:28)',
                '    at IncomingMessage.<anonymous> (/srv/shop/server.js:14:29)',
                '    at IncomingMessage.emit (node:events:508:28)',
                '    at Layer.handle (/srv/shop/node_modules/express/lib/router/layer.js:95:5)',
            ].join('\n')
            expect(summarizeError(text, 'text/plain')).toMatchObject({
                format: 'text',
                exception: 'TypeError',
                location: '/srv/shop/hooks/stripe.js:26',
                appFrames: ['/srv/shop/hooks/stripe.js:26', '/srv/shop/server.js:14'],
                totalFrames: 3,
            })
        })

        it('reads a Rails development page', () => {
            const page = `<!DOCTYPE html><html><head><title>Action Controller: Exception caught</title></head><body>
<header><h1>NoMethodError in OrdersController#create</h1></header>
<div id="container"><h2>undefined method &#39;amount&#39; for nil</h2>
<code>app/controllers/orders_controller.rb:12:in &#39;create&#39;</code>
<code>actionpack (8.0.1) lib/action_controller/metal/basic_implicit_render.rb:8:in &#39;send_action&#39;</code>
</div></body></html>`
            expect(summarizeError(page, 'text/html')).toMatchObject({
                exception: 'NoMethodError',
                location: 'app/controllers/orders_controller.rb:12',
                totalFrames: 2,
            })
        })

        it('reads a Python traceback from Flask', () => {
            const page = `<!doctype html><html><head><title>KeyError: 'amount' // Werkzeug Debugger</title></head><body>
<h1>KeyError</h1><div class="detail"><p class="errormsg">KeyError: &#x27;amount&#x27;</p></div>
<div class="traceback"><ul>
<li><div class="frame"><h4>File <cite class="filename">"/srv/venv/lib/python3.12/site-packages/flask/app.py"</cite>, line <em class="line">1511</em></h4></div></li>
<li><div class="frame"><h4>File <cite class="filename">"/srv/app/hooks.py"</cite>, line <em class="line">18</em>, in <code>stripe</code></h4></div></li>
</ul></div></body></html>`
            // Werkzeug splits "File ..., line N" over elements: the plain-text traceback below is what a 500 without the debugger sends
            expect(summarizeError(page, 'text/html')).toMatchObject({ exception: 'KeyError' })
            const plain = [
                'Traceback (most recent call last):',
                '  File "/srv/venv/lib/python3.12/site-packages/flask/app.py", line 1511, in wsgi_app',
                '  File "/srv/app/hooks.py", line 18, in stripe',
                "KeyError: 'amount'",
            ].join('\n')
            expect(summarizeError(plain, 'text/plain')).toMatchObject({
                exception: 'KeyError',
                location: '/srv/venv/lib/python3.12/site-packages/flask/app.py:1511',
                appFrames: ['/srv/app/hooks.py:18'],
            })
        })

        it('reads .NET and Java stack traces', () => {
            const dotnet = [
                'System.InvalidOperationException: Sequence contains no elements',
                '   at System.Linq.ThrowHelper.ThrowNoElementsException()',
                '   at Shop.Controllers.OrdersController.Pay() in /src/Shop/Controllers/OrdersController.cs:line 42',
            ].join('\n')
            expect(summarizeError(dotnet, 'text/plain')).toMatchObject({
                exception: 'System.InvalidOperationException',
                location: '/src/Shop/Controllers/OrdersController.cs:42',
            })
            const java = [
                'java.lang.NullPointerException: Cannot invoke "Order.total()" because "order" is null',
                '\tat com.example.shop.PaymentService.markPaid(PaymentService.java:31)',
            ].join('\n')
            expect(summarizeError(java, 'text/plain')).toMatchObject({
                exception: 'java.lang.NullPointerException',
                location: 'PaymentService.java:31',
            })
        })
    })
})
