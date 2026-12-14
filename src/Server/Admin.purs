-- The store admin portal (/admin), for members of the Rauthy admin group: recent
-- orders (with how each is fulfilled and the buyer's comments); users;
-- inventory. Page copy is edited in place on the pages (Server.Render's
-- copyBlock). Plain tables and POST forms; writes redirect back.
module Server.Admin
  ( adminOrdersPage
  , adminUsersPage
  , adminInventoryPage
  ) where

import Prelude
import Data.Array (null)
import Html (Attr(..), Html, cls, el, elVoid, text, whenH)
import Server.Layout (Chrome, layout)

type Order =
  { number :: String, date :: String, email :: String, product :: String, quantity :: Int, total :: String, status :: String, method :: String, comments :: String }

type OrdersVM = { | Chrome ( error :: String, orders :: Array Order ) }

-- waiting lists the products this person is waiting to hear are back.
type User = { email :: String, name :: String, since :: String, orders :: Int, spent :: String, lastOrder :: String, waiting :: String }

-- filter is the name of the product the list is narrowed to, or empty.
type UsersVM = { | Chrome ( error :: String, filter :: String, users :: Array User ) }

-- body is the section's source (saved or built-in); saved says which.

-- available is meaningless when untracked; below 0 means oversold. price is
-- dollars, like "40.00". A change is to the count or the price; from is "—"
-- for the starting count.
type Change = { at :: String, from :: String, to :: String, reason :: String }

type Stock =
  { slug :: String, name :: String, tracked :: Boolean, available :: Int, price :: String, sold :: Int, waiting :: Int, changes :: Array Change }

type InventoryVM = { | Chrome ( error :: String, notice :: String, products :: Array Stock ) }

adminNav :: String -> Html
adminNav current =
  el "nav" [ cls "admin-nav" ]
    [ link "/admin" "Orders"
    , link "/admin/users" "Users"
    , link "/admin/inventory" "Inventory"
    ]
  where
  link href label = el "a" [ cls (if href == current then "text-link admin-current" else "text-link"), A "href" href ] [ text label ]

errorLine :: String -> Html
errorLine message = whenH (message /= "") (el "p" [ cls "waitlist-error ui-status ui-status--danger", A "role" "alert" ] [ text message ])

table :: Array String -> Array (Array Html) -> Html
table headings rows =
  -- Scrolls sideways on its own when wider than a phone, not the page.
  el "div" [ cls "admin-table ui-table-scroll" ]
    [ el "table" [ cls "ui-table ui-table--mist" ]
        [ el "thead" [] [ el "tr" [] (map (\h -> el "th" [] [ text h ]) headings) ]
        , el "tbody" [] (map (\cells -> el "tr" [] (map (\c -> el "td" [] [ c ]) cells)) rows)
        ]
    ]

-- ---------------------------------------------------------------- orders

adminOrdersPage :: OrdersVM -> String
adminOrdersPage vm =
  layout vm $
    el "section" [ cls "admin" ]
      [ el "h1" [ cls "page-title" ] [ text "Admin" ]
      , adminNav "/admin"
      , el "h2" [ cls "section-title" ] [ text "Recent orders" ]
      , errorLine vm.error
      , if null vm.orders then el "p" [ cls "description" ] [ text "No orders yet." ]
        else
          table [ "Order", "Date", "Email", "Product", "Qty", "Total", "Status", "Delivery", "Comments" ]
            (map (\o -> [ text o.number, text o.date, text o.email, text o.product, text (show o.quantity), text o.total, text o.status, text o.method, text o.comments ]) vm.orders)
      ]

-- ---------------------------------------------------------------- users

adminUsersPage :: UsersVM -> String
adminUsersPage vm =
  layout vm $
    el "section" [ cls "admin" ]
      [ el "h1" [ cls "page-title" ] [ text "Admin" ]
      , adminNav "/admin/users"
      , if vm.filter == "" then el "h2" [ cls "section-title" ] [ text "Users" ]
        else el "h2" [ cls "section-title" ] [ text ("Waiting for " <> vm.filter) ]
      , whenH (vm.filter /= "") $
          el "p" [ cls "fine-print" ] [ text "Oldest request first. ", el "a" [ cls "text-link", A "href" "/admin/users" ] [ text "Show everyone" ] ]
      , errorLine vm.error
      , if null vm.users then el "p" [ cls "description" ] [ text (if vm.filter == "" then "Nobody yet." else "Nobody is waiting.") ]
        else
          table [ "Email", "Name", "Since", "Orders", "Spent", "Last order", "Waiting for" ]
            (map (\u -> [ text u.email, text u.name, text u.since, text (show u.orders), text u.spent, text u.lastOrder, text u.waiting ]) vm.users)
      ]

-- ---------------------------------------------------------------- inventory

adminInventoryPage :: InventoryVM -> String
adminInventoryPage vm =
  layout vm $
    el "section" [ cls "admin" ]
      ( [ el "h1" [ cls "page-title" ] [ text "Admin" ]
        , adminNav "/admin/inventory"
        , el "h2" [ cls "section-title" ] [ text "Inventory" ]
        , el "p" [ cls "description" ] [ text "The price of each product and how many shoppers can buy. Each paid order counts down; refunds don't add back. A new price applies from the next checkout." ]
        , errorLine vm.error
        , whenH (vm.notice /= "") (el "p" [ cls "admin-notice ui-alert ui-alert--success", A "role" "status" ] [ text vm.notice ])
        ]
          <> map stockForm vm.products
      )

stockForm :: Stock -> Html
stockForm p =
  el "div" [ cls "admin-form admin-stock" ]
    ( [ el "h3" [] [ text p.name ]
      , whenH (p.tracked && p.available < 0)
          (el "p" [ cls "admin-oversold ui-alert ui-alert--danger", A "role" "alert" ] [ text ("Oversold by " <> show (negate p.available) <> ". Refund an order or make more, then set the count.") ])
      , el "div" [ cls "admin-row" ]
          [ el "form" [ A "method" "post", A "action" ("/admin/inventory/" <> p.slug <> "/price") ]
              [ el "label" [ A "for" ("price-" <> p.slug) ] [ text "Price ($)" ]
              , elVoid "input" [ A "id" ("price-" <> p.slug), A "name" "price", A "type" "number", A "min" "0.50", A "max" "1000", A "step" "0.01", A "value" p.price, B "required" ]
              , el "button" [ cls "buy-button ui-button ui-button--block", A "type" "submit" ] [ text "Save price" ]
              ]
          , if not p.tracked then el "p" [ cls "fine-print" ] [ text "Stock not tracked: always available." ]
            else
              el "form" [ A "method" "post", A "action" ("/admin/inventory/" <> p.slug) ]
                [ elVoid "input" [ A "type" "hidden", A "name" "expected", A "value" (show p.available) ]
                , el "label" [ A "for" ("stock-" <> p.slug) ] [ text "Available" ]
                , elVoid "input" [ A "id" ("stock-" <> p.slug), A "name" "available", A "type" "number", A "min" "0", A "max" "999999", A "step" "1", A "value" (show (max 0 p.available)), B "required" ]
                , el "button" [ cls "buy-button ui-button ui-button--block", A "type" "submit" ] [ text "Save count" ]
                ]
          ]
      ]
        <>
          ( if not p.tracked then []
            else
              [ el "p" [ cls "fine-print" ] ([ text (show p.sold <> " sold in all. ") ] <> waitingLine)
              , whenH (p.waiting > 0 && p.available > 0) $
                  el "form" [ cls "admin-inline", A "method" "post", A "action" ("/admin/inventory/" <> p.slug <> "/notify") ]
                    [ el "button" [ cls "text-button ui-button ui-button--link", A "type" "submit" ] [ text ("Email " <> people p.waiting <> " that it's back") ] ]
              ]
          )
        <>
          [ whenH (not (null p.changes)) $
              el "details" [ cls "admin-history" ]
                [ el "summary" [ cls "text-button ui-button ui-button--link" ] [ text "Recent changes" ]
                , table [ "When", "From", "To", "Why" ] (map (\c -> [ text c.at, text c.from, text c.to, text c.reason ]) p.changes)
                ]
          ]
    )
  where
  people n = if n == 1 then "1 person" else show n <> " people"
  waitingLine
    | p.waiting == 0 = [ text "Nobody is waiting to hear it's back." ]
    | p.available > 0 = [ waitingLink, text " waiting to hear it's back." ]
    | otherwise = [ waitingLink, text " waiting to hear it's back; raise the count to email them." ]
  waitingLink = el "a" [ cls "text-link", A "href" ("/admin/users?waiting=" <> p.slug) ] [ text (people p.waiting) ]
