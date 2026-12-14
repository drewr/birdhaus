-- The store admin portal (/admin), for members of the Rauthy admin group: recent
-- orders (with how each is fulfilled and the buyer's comments); inventory; page
-- copy. Plain tables and POST forms; writes redirect back.
module Server.Admin
  ( adminOrdersPage
  , adminCopyPage
  , adminInventoryPage
  ) where

import Prelude
import Data.Array (null)
import Html (Attr(..), Html, cls, el, elVoid, text, whenH)
import Server.Layout (Chrome, layout)

type Order =
  { number :: String, date :: String, email :: String, product :: String, quantity :: Int, total :: String, status :: String, method :: String, comments :: String }

type OrdersVM = { | Chrome ( error :: String, orders :: Array Order ) }

-- body is the section's source (saved or built-in); saved says which.
type CopySection = { key :: String, label :: String, page :: String, body :: String, saved :: String }

type CopyVM = { | Chrome ( error :: String, sections :: Array CopySection ) }

-- available is meaningless when untracked; below 0 means oversold. from is
-- "—" for the starting count.
type Change = { at :: String, from :: String, to :: String, reason :: String }

type Stock =
  { slug :: String, name :: String, tracked :: Boolean, available :: Int, sold :: Int, waiting :: Int, changes :: Array Change }

type InventoryVM = { | Chrome ( error :: String, notice :: String, products :: Array Stock ) }

adminNav :: String -> Html
adminNav current =
  el "nav" [ cls "admin-nav" ]
    [ link "/admin" "Orders"
    , link "/admin/inventory" "Inventory"
    , link "/admin/site" "Page copy"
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

-- ---------------------------------------------------------------- inventory

adminInventoryPage :: InventoryVM -> String
adminInventoryPage vm =
  layout vm $
    el "section" [ cls "admin" ]
      ( [ el "h1" [ cls "page-title" ] [ text "Admin" ]
        , adminNav "/admin/inventory"
        , el "h2" [ cls "section-title" ] [ text "Inventory" ]
        , el "p" [ cls "description" ] [ text "How many of each product shoppers can buy. Each paid order counts down; refunds don't add back." ]
        , errorLine vm.error
        , whenH (vm.notice /= "") (el "p" [ cls "admin-notice ui-alert ui-alert--success", A "role" "status" ] [ text vm.notice ])
        ]
          <> map stockForm vm.products
      )

stockForm :: Stock -> Html
stockForm p =
  el "div" [ cls "admin-form admin-stock" ]
    ( [ el "h3" [] [ text p.name ] ]
        <> if not p.tracked then [ el "p" [ cls "fine-print" ] [ text "Not tracked: always available." ] ]
          else
            [ whenH (p.available < 0)
                (el "p" [ cls "admin-oversold ui-alert ui-alert--danger", A "role" "alert" ] [ text ("Oversold by " <> show (negate p.available) <> ". Refund an order or make more, then set the count.") ])
            , el "form" [ A "method" "post", A "action" ("/admin/inventory/" <> p.slug) ]
                [ elVoid "input" [ A "type" "hidden", A "name" "expected", A "value" (show p.available) ]
                , el "label" [ A "for" ("stock-" <> p.slug) ] [ text "Available" ]
                , elVoid "input" [ A "id" ("stock-" <> p.slug), A "name" "available", A "type" "number", A "min" "0", A "max" "999999", A "step" "1", A "value" (show (max 0 p.available)), B "required" ]
                , el "button" [ cls "buy-button ui-button ui-button--block", A "type" "submit" ] [ text "Save" ]
                ]
            , el "p" [ cls "fine-print" ] [ text (show p.sold <> " sold in all. " <> waitingLine) ]
            , whenH (p.waiting > 0 && p.available > 0) $
                el "form" [ cls "admin-inline", A "method" "post", A "action" ("/admin/inventory/" <> p.slug <> "/notify") ]
                  [ el "button" [ cls "text-button ui-button ui-button--link", A "type" "submit" ] [ text ("Email " <> people p.waiting <> " that it's back") ] ]
            , whenH (not (null p.changes)) $
                el "details" [ cls "admin-history" ]
                  [ el "summary" [ cls "text-button ui-button ui-button--link" ] [ text "Recent changes" ]
                  , table [ "When", "From", "To", "Why" ] (map (\c -> [ text c.at, text c.from, text c.to, text c.reason ]) p.changes)
                  ]
            ]
    )
  where
  people n = if n == 1 then "1 person" else show n <> " people"
  waitingLine
    | p.waiting == 0 = "Nobody is waiting to hear it's back."
    | p.available > 0 = people p.waiting <> " waiting to hear it's back."
    | otherwise = people p.waiting <> " waiting to hear it's back; raise the count to email them."

-- ---------------------------------------------------------------- page copy

adminCopyPage :: CopyVM -> String
adminCopyPage vm =
  layout vm $
    el "section" [ cls "admin" ]
      ( [ el "h1" [ cls "page-title" ] [ text "Admin" ]
        , adminNav "/admin/site"
        , el "h2" [ cls "section-title" ] [ text "Page copy" ]
        , el "p" [ cls "description" ] [ text "Write in Markdown or HTML. Scripts and styles are removed. Leave a section empty to go back to its built-in text." ]
        , errorLine vm.error
        ]
          <> map copyForm vm.sections
      )

copyForm :: CopySection -> Html
copyForm s =
  el "form" [ cls "admin-form admin-copy", A "method" "post", A "action" ("/admin/site/" <> s.key) ]
    [ el "h3" [] [ text s.label ]
    , el "p" [ cls "fine-print" ] [ text (s.saved <> " "), el "a" [ cls "text-link", A "href" s.page ] [ text "View page" ] ]
    , el "label" [ A "for" ("copy-" <> s.key) ] [ text "Text" ]
    , el "textarea" [ A "id" ("copy-" <> s.key), A "name" "body", A "rows" "14", A "maxlength" "20000" ] [ text s.body ]
    , el "button" [ cls "buy-button ui-button ui-button--block", A "type" "submit" ] [ text "Save" ]
    ]
