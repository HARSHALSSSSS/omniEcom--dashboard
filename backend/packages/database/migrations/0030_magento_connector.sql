-- Magento joins the marketplace connectors: widen the allowed marketplace codes. No data changes, so it is safe on a populated database.
ALTER TABLE "marketplace_accounts" DROP CONSTRAINT IF EXISTS "marketplace_accounts_marketplace_chk";--> statement-breakpoint
ALTER TABLE "marketplace_accounts" ADD CONSTRAINT "marketplace_accounts_marketplace_chk" CHECK (marketplace IN ('amazon_in', 'flipkart', 'myntra', 'snapdeal', 'shopify', 'woocommerce', 'magento', 'meesho', 'mock'));
