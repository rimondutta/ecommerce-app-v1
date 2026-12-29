import type { MetadataRoute } from 'next';
import connectToDatabase from '@/lib/db';
import Product from '@/models/Product';
import BlogPost from '@/models/BlogPost';
import Category from '@/models/Category';

export const revalidate = 3600;

const SITEMAP_URL_CAP = 49000;

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const rawBaseUrl =
    process.env.NEXT_PUBLIC_SITE_URL ||
    process.env.NEXTAUTH_URL ||
    'https://toyhourse.shop';
  const baseUrl = rawBaseUrl.trim().replace(/\/+$/, '');

  const staticPages: MetadataRoute.Sitemap = [
    {
      url: baseUrl,
      lastModified: new Date(),
      changeFrequency: 'daily',
      priority: 1,
    },
    {
      url: `${baseUrl}/products`,
      lastModified: new Date(),
      changeFrequency: 'daily',
      priority: 0.9,
    },
    {
      url: `${baseUrl}/blogs`,
      lastModified: new Date(),
      changeFrequency: 'weekly',
      priority: 0.7,
    },
  ];

  try {
    await connectToDatabase();

    const entries: MetadataRoute.Sitemap = [...staticPages];
    const remainingBudget = () => Math.max(0, SITEMAP_URL_CAP - entries.length);

    // Fetch active categories
    const categories = (await Category.find({ isActive: true })
      .select('slug updatedAt')
      .sort({ updatedAt: -1 })
      .limit(Math.min(5000, remainingBudget()))
      .lean()) as Array<{ slug?: string; updatedAt?: Date }>;

    for (const cat of categories) {
      if (cat.slug) {
        entries.push({
          url: `${baseUrl}/products?category=${encodeURIComponent(cat.slug)}`,
          lastModified: cat.updatedAt || new Date(),
          changeFrequency: 'weekly',
          priority: 0.7,
        });
      }
    }

    // Fetch published blog posts
    const blogs = (await BlogPost.find({ isPublished: true })
      .select('slug updatedAt')
      .sort({ publishedAt: -1 })
      .limit(Math.min(5000, remainingBudget()))
      .lean()) as Array<{ slug?: string; updatedAt?: Date }>;

    for (const blog of blogs) {
      if (blog.slug) {
        entries.push({
          url: `${baseUrl}/blogs/${encodeURIComponent(blog.slug)}`,
          lastModified: blog.updatedAt || new Date(),
          changeFrequency: 'monthly',
          priority: 0.6,
        });
      }
    }

    // Stream published products in bounded cursor batches up to protocol limit
    if (remainingBudget() > 0) {
      const productCursor = Product.find({ isPublished: true })
        .select('slug updatedAt')
        .sort({ updatedAt: -1 })
        .limit(remainingBudget())
        .lean()
        .cursor({ batchSize: 500 });

      for await (const doc of productCursor) {
        const prod = doc as { slug?: string; updatedAt?: Date };
        if (prod.slug) {
          entries.push({
            url: `${baseUrl}/products/${encodeURIComponent(prod.slug)}`,
            lastModified: prod.updatedAt || new Date(),
            changeFrequency: 'weekly',
            priority: 0.8,
          });
        }
      }
    }

    return entries;
  } catch (error) {
    console.error('Failed to connect to database for sitemap generation:', error);
    return staticPages;
  }
}
