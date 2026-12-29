use std::{collections::HashMap, convert::Infallible, future::Future, sync::Arc};

use artemis_axum::GraphQL;
use artemis_dataloader::BatchLoader;
use artemis_schema_first::{Enum, InputObject, SimpleObject};
use artemis_server::{Error, Id, IntoValue, Server, Value};

const SCHEMA: &str = include_str!("../schema.graphql");
const AUTHOR_COUNT: usize = 100;
const BOOK_COUNT: usize = 1000;
const GENRES: [Genre; 5] = [
    Genre::Fiction,
    Genre::Mystery,
    Genre::Science,
    Genre::History,
    Genre::Fantasy,
];

#[derive(Enum, Clone, Copy)]
enum Genre {
    Fiction,
    Mystery,
    Science,
    History,
    Fantasy,
}

#[derive(SimpleObject)]
#[graphql(resolvers = "author")]
struct Book {
    id: Id,
    title: String,
    year: i32,
    pages: i32,
    rating: f64,
    genre: Genre,
    #[graphql(skip)]
    author_id: usize,
}

#[derive(SimpleObject)]
#[graphql(resolvers = "books")]
struct Author {
    id: Id,
    name: String,
    #[graphql(skip)]
    number: usize,
}

#[derive(InputObject)]
struct AddBookInput {
    title: String,
    year: i32,
    pages: i32,
    rating: f64,
    genre: Genre,
    author_id: Id,
}

/// The dataset from docs/SPEC.md, built once at startup.
struct Data {
    books: Vec<Arc<Book>>,
    authors: Vec<Arc<Author>>,
    books_by_author: Vec<Vec<Arc<Book>>>,
}

impl Data {
    fn new() -> Self {
        let authors = (1..=AUTHOR_COUNT)
            .map(|n| {
                Arc::new(Author {
                    id: Id::from(n.to_string()),
                    name: format!("Author {n}"),
                    number: n,
                })
            })
            .collect();
        let mut books = Vec::with_capacity(BOOK_COUNT);
        let mut books_by_author = vec![Vec::new(); AUTHOR_COUNT];
        for n in 1..=BOOK_COUNT {
            let author_id = (n - 1) % AUTHOR_COUNT + 1;
            let book = Arc::new(Book {
                id: Id::from(n.to_string()),
                title: format!("Book {n}"),
                year: 1900 + (n % 125) as i32,
                pages: 100 + ((n * 7) % 900) as i32,
                rating: (n % 50) as f64 / 10.0,
                genre: GENRES[n % GENRES.len()],
                author_id,
            });
            books_by_author[author_id - 1].push(Arc::clone(&book));
            books.push(book);
        }
        Self {
            books,
            authors,
            books_by_author,
        }
    }
}

fn to_value_list<T: Clone + IntoValue>(items: &[T]) -> Value {
    Value::List(items.iter().cloned().map(IntoValue::into_value).collect())
}

fn first<T: Clone + IntoValue>(items: &[T], count: i64) -> Value {
    let len = (count.max(0) as usize).min(items.len());
    to_value_list(&items[..len])
}

/// Batch function behind `Book.author`. Every request gets its own loader.
#[derive(Clone)]
struct AuthorLoader(Arc<Data>);

impl BatchLoader for AuthorLoader {
    type Key = usize;
    type Value = Arc<Author>;
    type Error = Infallible;

    fn load_batch(
        &self,
        ids: &[usize],
    ) -> impl Future<Output = Result<HashMap<usize, Arc<Author>>, Infallible>> + Send {
        let found = ids
            .iter()
            .filter_map(|&id| {
                let author = self.0.authors.get(id.checked_sub(1)?)?;
                Some((id, Arc::clone(author)))
            })
            .collect();
        std::future::ready(Ok(found))
    }
}

fn server(data: Arc<Data>) -> Server {
    Server::builder()
        .sdl_named("schema.graphql", SCHEMA)
        .loader(AuthorLoader(Arc::clone(&data)))
        .app_data_arc(data)
        .query("hello", |_| Ok("world"))
        .query("book", |ctx| {
            let id = ctx.arg_ref::<&str>("id")?;
            let data = ctx.data::<Data>()?;
            Ok(id
                .parse::<usize>()
                .ok()
                .and_then(|n| data.books.get(n.checked_sub(1)?))
                .cloned())
        })
        .query("books", |ctx| {
            Ok(first(&ctx.data::<Data>()?.books, ctx.arg("first")?))
        })
        .query("authors", |ctx| {
            Ok(first(&ctx.data::<Data>()?.authors, ctx.arg("first")?))
        })
        .mutation("addBook", |ctx| {
            let input: AddBookInput = ctx.arg("input")?;
            let author_id = input
                .author_id
                .parse::<usize>()
                .map_err(|_| Error::new("authorId is not a number"))?;
            Ok(Book {
                id: Id::from((BOOK_COUNT + 1).to_string()),
                title: input.title,
                year: input.year,
                pages: input.pages,
                rating: input.rating,
                genre: input.genre,
                author_id,
            })
        })
        .resolver("Book", "author", |ctx| {
            let loader = ctx.loader::<AuthorLoader>()?;
            let author_id = ctx.parent::<Book>()?.author_id;
            Ok(async move {
                loader
                    .load(author_id)
                    .await?
                    .ok_or_else(|| Error::new(format!("author {author_id} not found")))
            })
        })
        .resolver("Author", "books", |ctx| {
            let number = ctx.parent::<Author>()?.number;
            Ok(to_value_list(
                &ctx.data::<Data>()?.books_by_author[number - 1],
            ))
        })
        .build()
        .expect("every registration matches the schema")
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let app =
        axum::Router::new().route_service("/graphql", GraphQL::new(server(Arc::new(Data::new()))));
    let port = std::env::var("PORT").unwrap_or_else(|_| "8000".into());
    let listener = tokio::net::TcpListener::bind(format!("0.0.0.0:{port}")).await?;
    axum::serve(listener, app).await
}
